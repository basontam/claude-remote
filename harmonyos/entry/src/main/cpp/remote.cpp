// SSH connections and channels stay in the app process. Blocking libssh calls run on N-API workers.
#include <napi/native_api.h>
#include <libssh/libssh.h>
#include <chrono>
#include <algorithm>
#include <cstring>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <vector>
#include <unistd.h>
#include <cerrno>
#include <cstdio>
#include <poll.h>
#include <openssl/evp.h>
#include <array>
#include <sys/socket.h>
#include <sys/stat.h>
#include <netinet/in.h>
#include <netinet/tcp.h>

namespace {
using Session = std::unique_ptr<ssh_session_struct, decltype(&ssh_free)>;
using Channel = std::unique_ptr<ssh_channel_struct, decltype(&ssh_channel_free)>;
using Key = std::unique_ptr<ssh_key_struct, decltype(&ssh_key_free)>;
using Text = std::unique_ptr<char, decltype(&ssh_string_free_char)>;
std::mutex serial, uploadLock;
std::string uploadId, cancelledUpload;
uint64_t uploadedBytes=0;
std::string uploadControl(const std::string& op,const std::string& id) {
    std::lock_guard<std::mutex> lock(uploadLock);
    if(op=="upload-cancel")cancelledUpload=id;
    return id==uploadId ? std::to_string(uploadedBytes) : "0";
}
Session live(nullptr, ssh_free);
Channel pty(nullptr, ssh_channel_free);
std::string owner, attachment;
void require(bool test, const char* msg) { if (!test) throw std::runtime_error(msg); }
void check(int rc, ssh_session session) {
    if (rc != SSH_OK) throw std::runtime_error(ssh_get_error(session));
}
void reset() {
    pty.reset(); attachment.clear(); owner.clear();
    if (live) ssh_disconnect(live.get());
    live.reset();
}
Session dial(const std::vector<std::string>& a) {
    Session s(ssh_new(), ssh_free);
    require(bool(s), "无法分配 SSH 会话");
    const unsigned port = std::stoul(a.at(1));
    const long timeout = 8;
    const int no = 0;
    require(port > 0 && port <= 65535 && !a.at(0).empty() && !a.at(2).empty(), "SSH 主机配置不完整");
    check(ssh_options_set(s.get(), SSH_OPTIONS_PROCESS_CONFIG, &no), s.get());
    check(ssh_options_set(s.get(), SSH_OPTIONS_HOST, a[0].c_str()), s.get());
    check(ssh_options_set(s.get(), SSH_OPTIONS_PORT, &port), s.get());
    check(ssh_options_set(s.get(), SSH_OPTIONS_USER, a[2].c_str()), s.get());
    check(ssh_options_set(s.get(), SSH_OPTIONS_TIMEOUT, &timeout), s.get());
    check(ssh_connect(s.get()), s.get());
    socket_t fd = ssh_get_fd(s.get());
    if (fd != SSH_INVALID_SOCKET) {
        int yes = 1;
        setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, &yes, sizeof(yes));
        setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &yes, sizeof(yes));
#ifdef TCP_KEEPIDLE
        int idle = 15;
        setsockopt(fd, IPPROTO_TCP, TCP_KEEPIDLE, &idle, sizeof(idle));
#endif
#ifdef TCP_KEEPINTVL
        int intvl = 10;
        setsockopt(fd, IPPROTO_TCP, TCP_KEEPINTVL, &intvl, sizeof(intvl));
#endif
#ifdef TCP_KEEPCNT
        int cnt = 4;
        setsockopt(fd, IPPROTO_TCP, TCP_KEEPCNT, &cnt, sizeof(cnt));
#endif
    }
    return s;
}
std::string fingerprint(ssh_session s) {
    ssh_key raw=nullptr; check(ssh_get_server_publickey(s,&raw), s);
    Key key(raw, ssh_key_free);
    unsigned char* hash=nullptr; size_t len=0;
    check(ssh_get_publickey_hash(key.get(), SSH_PUBLICKEY_HASH_SHA256, &hash,&len),s);
    Text fp(ssh_get_fingerprint_hash(SSH_PUBLICKEY_HASH_SHA256,hash,len),ssh_string_free_char);
    ssh_clean_pubkey_hash(&hash); require(bool(fp),"无法读取服务器指纹"); return fp.get();
}
std::string makeKey(const std::vector<std::string>& a, bool import) {
    ssh_key raw=nullptr;
    require(!a.at(1).empty(),"缺少设备密钥保护口令");
    if (import) {
        require(ssh_pki_import_privkey_base64(a.at(2).c_str(),a.at(3).c_str(),nullptr,nullptr,&raw)==SSH_OK,"私钥格式或解锁口令不正确");
    } else {
        bool rsa=a.at(2)=="RSA 4096";
        require(ssh_pki_generate(rsa?SSH_KEYTYPE_RSA:SSH_KEYTYPE_ED25519,rsa?4096:0,&raw)==SSH_OK,"密钥生成失败");
    }
    Key key(raw,ssh_key_free);
    char* encoded=nullptr;
    require(ssh_pki_export_pubkey_base64(key.get(),&encoded)==SSH_OK,"无法导出公钥");
    Text pub(encoded,ssh_string_free_char);
    std::string line=std::string(ssh_key_type_to_char(ssh_key_type(key.get())))+" "+pub.get()+" harmony-mobile";
    const auto& path=a.at(0);
    require(access(path.c_str(),F_OK)!=0,"密钥文件已存在");
    if(ssh_pki_export_privkey_file(key.get(),a.at(1).c_str(),nullptr,nullptr,path.c_str())!=SSH_OK || chmod(path.c_str(),0600)!=0) {
        unlink(path.c_str());throw std::runtime_error("保存加密私钥失败");
    }
    return line;
}
void writeAll(ssh_channel ch,const std::string& data) {
    size_t off=0;
    while(off<data.size()) {
        int n=ssh_channel_write(ch,data.data()+off,std::min<size_t>(32768,data.size()-off));
        require(n>0,"SSH 写入中断，请核对远端回执");off+=n;
    }
}
Channel openChannel(ssh_session s) {
    Channel c(ssh_channel_new(s),ssh_channel_free);require(bool(c),"无法分配 SSH 通道");
    check(ssh_channel_open_session(c.get()),s);return c;
}
std::string readReply(ssh_channel channel,FILE* file) {
    std::string out,err;
    auto deadline=std::chrono::steady_clock::now()+std::chrono::seconds(30);
    for(;;) {
        bool got=false;
        for (int type=0;type<2;++type) {
            char buf[65536];int n=ssh_channel_read_nonblocking(channel,buf,sizeof(buf),type);
            require(n!=SSH_ERROR,"SSH 命令读取中断");
            if(n>0){
                if(file && !type) require(fwrite(buf,1,n,file)==static_cast<size_t>(n),"写入下载缓存失败，请检查可用空间");
                else (type?err:out).append(buf,n);
                got=true;
            }
        }
        require(out.size()+err.size()<=12*1024*1024,"远端响应过大");
        if(got)deadline=std::chrono::steady_clock::now()+std::chrono::seconds(30);
        if(!got && ssh_channel_is_eof(channel))break;
        require(std::chrono::steady_clock::now()<deadline,"远端命令超时");
        if(!got)usleep(12000);
    }
    int exit=ssh_channel_get_exit_status(channel);
    if(exit!=0)throw std::runtime_error(err.empty()?"远端命令失败（"+std::to_string(exit)+"）":err.substr(0,400));
    return out;
}
std::string exec(ssh_session s,const std::string& cmd,const std::string& input,FILE* file=nullptr) {
    Channel c=openChannel(s);check(ssh_channel_request_exec(c.get(),cmd.c_str()),s);
    writeAll(c.get(),input);check(ssh_channel_send_eof(c.get()),s);
    return readReply(c.get(),file);
}
std::string upload(ssh_session session,const std::vector<std::string>& args) {
    const auto& id=args.at(4);
    const int fd=std::stoi(args.at(2));
    const auto expected=std::stoull(args.at(3));
    struct stat info{};
    require(fstat(fd,&info)==0 && S_ISREG(info.st_mode) && static_cast<uint64_t>(info.st_size)==expected,"所选文件大小发生变化");
    {std::lock_guard<std::mutex> lock(uploadLock);uploadId=id;uploadedBytes=0;}
    std::unique_ptr<EVP_MD_CTX,decltype(&EVP_MD_CTX_free)> hash(EVP_MD_CTX_new(),EVP_MD_CTX_free);
    require(hash && EVP_DigestInit_ex(hash.get(),EVP_sha256(),nullptr)==1,"无法校验上传内容");
    Channel channel=openChannel(session);check(ssh_channel_request_exec(channel.get(),args.at(1).c_str()),session);
    std::array<char,65536> buffer;
    uint64_t total=0;
    for(;;){
        {std::lock_guard<std::mutex> lock(uploadLock);require(cancelledUpload!=id,"已取消上传");}
        const auto n=read(fd,buffer.data(),buffer.size());
        if(n<0 && errno==EINTR)continue;
        require(n>=0,"无法读取选择器提供的文件");
        if(!n)break;
        total+=n;
        require(total<=expected,"所选文件在上传时发生变化");
        require(EVP_DigestUpdate(hash.get(),buffer.data(),n)==1,"无法校验上传内容");
        writeAll(channel.get(),std::string(buffer.data(),n));
        {std::lock_guard<std::mutex> lock(uploadLock);uploadedBytes=total;}
    }
    require(total==expected,"文件读取不完整");
    check(ssh_channel_send_eof(channel.get()),session);
    const auto result=readReply(channel.get(),nullptr);
    unsigned char digest[EVP_MAX_MD_SIZE];unsigned int size=0;
    require(EVP_DigestFinal_ex(hash.get(),digest,&size)==1 && size==32,"无法校验上传内容");
    std::string hex;const char chars[]="0123456789abcdef";
    for(unsigned i=0;i<size;i++){hex+=chars[digest[i]>>4];hex+=chars[digest[i]&15];}
    return hex+"\n"+result;
}
std::string perform(const std::string& op,const std::vector<std::string>& a) {
    if(op=="upload-progress" || op=="upload-cancel")return uploadControl(op,a.at(0));
    std::lock_guard<std::mutex> lock(serial);
    if(op=="generate"||op=="import")return makeKey(a,op=="import");
    if(op=="probe"||op=="login"||op=="authorize") {
        auto s=dial(a);auto fp=fingerprint(s.get());
        if(op=="probe")return fp;
        require(fp==a.at(3),"服务器指纹已变化，已阻止认证");
        if(op=="authorize"){
            require(ssh_userauth_password(s.get(),nullptr,a.at(4).c_str())==SSH_AUTH_SUCCESS,"服务器拒绝密码登录");
            const auto& line=a.at(5);
            require(line.find_first_of("\r\n")==std::string::npos&&line.size()<16384,"无效的公钥行");
            return exec(s.get(),"umask 077; mkdir -p \"$HOME/.ssh\" && touch \"$HOME/.ssh/authorized_keys\" && IFS= read -r k && { grep -qxF -- \"$k\" \"$HOME/.ssh/authorized_keys\" || printf '\\n%s\\n' \"$k\" >> \"$HOME/.ssh/authorized_keys\"; }",line+"\n");
        }
        ssh_key raw=nullptr;
        require(ssh_pki_import_privkey_file(a.at(4).c_str(),a.at(5).c_str(),nullptr,nullptr,&raw)==SSH_OK,"设备私钥无法解锁");
        Key key(raw,ssh_key_free);
        require(ssh_userauth_publickey(s.get(),nullptr,key.get())==SSH_AUTH_SUCCESS,"服务器拒绝公钥，请核对目标账户的 authorized_keys");
        auto next=a.at(6);reset();live=std::move(s);owner=next;return fp;
    }
    require(live&&a.at(0)==owner,"SSH 连接已更换或已断开");
    if(op=="close"){reset();return "";}
    if(op=="detach"){
        if(attachment==a.at(1)){pty.reset();attachment.clear();}
        return "";
    }
    if(op=="online"){
        if(!ssh_is_connected(live.get()) || (ssh_get_status(live.get()) & (SSH_CLOSED|SSH_CLOSED_ERROR)))return "";
        pollfd info{ssh_get_fd(live.get()),POLLIN,0};
        if(poll(&info,1,0)>0){
            if(info.revents & (POLLHUP|POLLERR|POLLNVAL))return "";
            char byte;
            if((info.revents & POLLIN) && recv(info.fd,&byte,1,MSG_PEEK|MSG_DONTWAIT)==0)return "";
        }
        return "online";
    }
    if(op=="keepalive"){
        if(!ssh_is_connected(live.get()) || (ssh_get_status(live.get()) & (SSH_CLOSED|SSH_CLOSED_ERROR)))return "";
        if(ssh_send_ignore(live.get(),"")!=SSH_OK)return "";
        return "online";
    }
    require(ssh_is_connected(live.get()),"SSH 已断开");
    if(op=="exec")return exec(live.get(),a.at(1),a.at(2));
    if(op=="upload")return upload(live.get(),a);
    if(op=="download"){
        std::unique_ptr<FILE,decltype(&fclose)> file(fopen(a.at(3).c_str(),"wbx"),fclose);
        require(bool(file),"无法创建本地下载缓存");
        exec(live.get(),a.at(1),a.at(2),file.get());
        require(fflush(file.get())==0,"保存文件失败，请检查可用空间");
        return "";
    }
    if(op=="attach"){
        auto c=openChannel(live.get());
        check(ssh_channel_request_pty_size(c.get(),"xterm-256color",110,38),live.get());
        check(ssh_channel_request_exec(c.get(),a.at(1).c_str()),live.get());
        pty=std::move(c);attachment=a.at(2);return "";
    }
    require(pty && attachment==a.at(1)&&!ssh_channel_is_eof(pty.get()),"远端会话已结束或已切换");
    if(op=="drain"){
        char b[8192];int n;
        for(int i=0;i<64;++i){n=ssh_channel_read_nonblocking(pty.get(),b,sizeof(b),0);if(n<=0){require(n!=SSH_ERROR,"会话读取失败");break;}}
        return "";
    }
    if(op=="input"){writeAll(pty.get(),a.at(2));return "";}
    throw std::runtime_error("未知传输操作");
}
struct Work{std::string op,result,error;std::vector<std::string> args;napi_async_work work{};napi_deferred done{};};
std::string stringArg(napi_env env,napi_value value){
    size_t n=0;require(napi_get_value_string_utf8(env,value,nullptr,0,&n)==napi_ok&&n<16*1024*1024,"参数类型或长度错误");
    std::vector<char> data(n+1);napi_get_value_string_utf8(env,value,data.data(),data.size(),&n);
    return std::string(data.data(),n);
}
napi_value request(napi_env env,napi_callback_info info){
    auto w=std::make_unique<Work>();
    try{
        napi_value argv[2];size_t n=2;napi_get_cb_info(env,info,&n,argv,nullptr,nullptr);require(n==2,"参数不足");
        w->op=stringArg(env,argv[0]);uint32_t count=0;require(napi_get_array_length(env,argv[1],&count)==napi_ok&&count<=10,"参数过多");
        for(unsigned i=0;i<count;++i){napi_value v;napi_get_element(env,argv[1],i,&v);w->args.push_back(stringArg(env,v));}
        napi_value promise;napi_create_promise(env,&w->done,&promise);
        auto run=[](napi_env,void* arg){auto* w=static_cast<Work*>(arg);try{w->result=perform(w->op,w->args);}catch(const std::exception& e){w->error=e.what();}for(auto& s:w->args)std::fill(s.begin(),s.end(),'\0');};
        auto end=[](napi_env e,napi_status status,void* arg){std::unique_ptr<Work>w(static_cast<Work*>(arg));napi_value v;
            if(status!=napi_ok&&w->error.empty())w->error="SSH 工作已取消";
            const auto& s=w->error.empty()?w->result:w->error;napi_create_string_utf8(e,s.c_str(),s.size(),&v);
            if(w->error.empty())napi_resolve_deferred(e,w->done,v);else{napi_value ex;napi_create_error(e,nullptr,v,&ex);napi_reject_deferred(e,w->done,ex);}
            napi_delete_async_work(e,w->work);};
        require(napi_create_async_work(env,nullptr,argv[0],run,end,w.get(),&w->work)==napi_ok,"无法创建 SSH 任务");
        require(napi_queue_async_work(env,w->work)==napi_ok,"无法调度 SSH 任务");w.release();return promise;
    }catch(const std::exception&e){napi_throw_error(env,nullptr,e.what());return nullptr;}
}
napi_value init(napi_env e,napi_value exports){napi_property_descriptor p={"request",nullptr,request,nullptr,nullptr,nullptr,napi_default,nullptr};napi_define_properties(e,exports,1,&p);return exports;}
napi_module mod={1,0,nullptr,init,"remote",nullptr,{nullptr}};
}
extern "C" __attribute__((constructor)) void registerRemote(){napi_module_register(&mod);}
