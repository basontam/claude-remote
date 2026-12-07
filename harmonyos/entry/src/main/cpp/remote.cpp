// SSH connections and channels stay in the app process. Blocking libssh calls run on N-API workers.
#ifndef CLAUDE_REMOTE_APPLE_BRIDGE
#include <napi/native_api.h>
#endif
#include <libssh/libssh.h>
#include <atomic>
#include <chrono>
#include <algorithm>
#include <cstdint>
#include <cstring>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <unordered_map>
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
std::mutex serial, uploadLock, fdLock;
std::atomic<uint64_t> abortGen{0};
socket_t activeFd = SSH_INVALID_SOCKET;
std::string activeOwner;
std::string uploadId, cancelledUpload;
uint64_t uploadedBytes=0;
std::string uploadControl(const std::string& op,const std::string& id) {
    std::lock_guard<std::mutex> lock(uploadLock);
    if(op=="upload-cancel")cancelledUpload=id;
    return id==uploadId ? std::to_string(uploadedBytes) : "0";
}
struct PtySlot {
    Channel ch;
    uint64_t lastUsed;
    std::string tail;
    PtySlot(Channel c, uint64_t t) : ch(std::move(c)), lastUsed(t) {}
};
constexpr size_t MAX_PTYS = 6;
Session live(nullptr, ssh_free);
std::unordered_map<std::string, PtySlot> ptys;
uint64_t ptyUseSeq = 0;
std::string owner;
void setActiveSocket(socket_t fd, const std::string& own) {
    std::lock_guard<std::mutex> lock(fdLock);
    activeFd = fd;
    activeOwner = own;
}
void abortActiveSocket(const std::string& expectedOwner = "") {
    std::lock_guard<std::mutex> lock(fdLock);
    if (!expectedOwner.empty() && activeOwner != expectedOwner) return;
    abortGen.fetch_add(1, std::memory_order_release);
    if (activeFd != SSH_INVALID_SOCKET) {
        ::shutdown(activeFd, SHUT_RDWR);
    }
}
bool isSocketLocallyDead(ssh_session s) {
    if (!s || !ssh_is_connected(s) || (ssh_get_status(s) & (SSH_CLOSED | SSH_CLOSED_ERROR))) return true;
    socket_t fd = ssh_get_fd(s);
    if (fd == SSH_INVALID_SOCKET) return true;
    pollfd info{fd, POLLIN, 0};
    if (poll(&info, 1, 0) > 0) {
        if (info.revents & (POLLHUP | POLLERR | POLLNVAL)) return true;
        char byte;
        if ((info.revents & POLLIN) && recv(info.fd, &byte, 1, MSG_PEEK | MSG_DONTWAIT) == 0) return true;
    }
    return false;
}
void require(bool test, const char* msg) { if (!test) throw std::runtime_error(msg); }
void check(int rc, ssh_session session) {
    if (rc != SSH_OK) throw std::runtime_error(ssh_get_error(session));
}
void closeChannel(Channel& ch) {
    if (ch) {
        ssh_channel_send_eof(ch.get());
        ssh_channel_close(ch.get());
        ch.reset();
    }
}
void closeAllPtys() {
    for (auto& kv : ptys) {
        closeChannel(kv.second.ch);
    }
    ptys.clear();
}
void evictOldestPtyIfFull(const std::string& keepToken) {
    while (ptys.size() >= MAX_PTYS) {
        auto oldest = ptys.end();
        for (auto it = ptys.begin(); it != ptys.end(); ++it) {
            if (it->first == keepToken) continue;
            if (oldest == ptys.end() || it->second.lastUsed < oldest->second.lastUsed) {
                oldest = it;
            }
        }
        if (oldest == ptys.end()) break;
        closeChannel(oldest->second.ch);
        ptys.erase(oldest);
    }
}
void drainSlot(PtySlot& slot, bool& peerDetached, bool& eof) {
    char b[8192];
    for (int i = 0; i < 64; ++i) {
        int n = ssh_channel_read_nonblocking(slot.ch.get(), b, sizeof(b), 0);
        if (n == SSH_ERROR) {
            eof = true;
            return;
        }
        if (n <= 0) break;
        size_t keep = static_cast<size_t>(n);
        if (keep >= 256) {
            slot.tail.assign(b + (keep - 256), 256);
        } else {
            slot.tail.append(b, keep);
            if (slot.tail.size() > 256) slot.tail.erase(0, slot.tail.size() - 256);
        }
    }
    if (ssh_channel_is_eof(slot.ch.get())) {
        eof = true;
        int exitCode = ssh_channel_get_exit_status(slot.ch.get());
        if (slot.tail.find("[detached") != std::string::npos || exitCode == 0) {
            peerDetached = true;
        }
    }
}
void reset() {
    setActiveSocket(SSH_INVALID_SOCKET, "");
    closeAllPtys(); owner.clear();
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
#elif defined(__APPLE__) && defined(TCP_KEEPALIVE)
        int idle = 15;
        setsockopt(fd, IPPROTO_TCP, TCP_KEEPALIVE, &idle, sizeof(idle));
#endif
#ifdef TCP_KEEPINTVL
        int intvl = 5;
        setsockopt(fd, IPPROTO_TCP, TCP_KEEPINTVL, &intvl, sizeof(intvl));
#endif
#ifdef TCP_KEEPCNT
        int cnt = 3;
        setsockopt(fd, IPPROTO_TCP, TCP_KEEPCNT, &cnt, sizeof(cnt));
#endif
#ifdef TCP_USER_TIMEOUT
        unsigned int userTimeout = 10000;
        setsockopt(fd, IPPROTO_TCP, TCP_USER_TIMEOUT, &userTimeout, sizeof(userTimeout));
#elif defined(__APPLE__) && defined(TCP_RXT_CONNDROPTIME)
        int dropSeconds = 10;
        setsockopt(fd, IPPROTO_TCP, TCP_RXT_CONNDROPTIME, &dropSeconds, sizeof(dropSeconds));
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
    std::string line=std::string(ssh_key_type_to_char(ssh_key_type(key.get())))+" "+pub.get();
#ifdef CLAUDE_REMOTE_APPLE_BRIDGE
    line += " ios-mobile";
#else
    line += " harmony-mobile";
#endif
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
std::string readReply(ssh_session session,ssh_channel channel,FILE* file) {
    std::string out,err;
    std::vector<char> buf(131072);
    auto deadline=std::chrono::steady_clock::now()+std::chrono::seconds(45);
    const socket_t fd=ssh_get_fd(session);
    const uint64_t gen=abortGen.load(std::memory_order_acquire);
    for(;;) {
        require(abortGen.load(std::memory_order_acquire)==gen,"SSH 已断开");
        bool got=false;
        for (int type=0;type<2;++type) {
            for(;;) {
                int n=ssh_channel_read_nonblocking(channel,buf.data(),static_cast<uint32_t>(buf.size()),type);
                require(n!=SSH_ERROR,"SSH 命令读取中断");
                if(n<=0)break;
                if(file && !type) require(fwrite(buf.data(),1,static_cast<size_t>(n),file)==static_cast<size_t>(n),"写入下载缓存失败，请检查可用空间");
                else (type?err:out).append(buf.data(),static_cast<size_t>(n));
                got=true;
                if(!file) require(out.size()+err.size()<=12*1024*1024,"远端响应过大");
            }
        }
        if(got)deadline=std::chrono::steady_clock::now()+std::chrono::seconds(45);
        if(!got && ssh_channel_is_eof(channel))break;
        require(std::chrono::steady_clock::now()<deadline,"远端命令超时");
        if(!got) {
            if(fd!=SSH_INVALID_SOCKET) {
                pollfd pfd{fd,POLLIN,0};
                int pr=poll(&pfd,1,20);
                if(pr>0 && !(pfd.revents & POLLIN) && (pfd.revents & (POLLERR|POLLNVAL))) {
                    throw std::runtime_error("SSH 已断开");
                }
            } else {
                usleep(2000);
            }
        }
    }
    int exit=ssh_channel_get_exit_status(channel);
    if(exit!=0)throw std::runtime_error(err.empty()?"远端命令失败（"+std::to_string(exit)+"）":err.substr(0,400));
    return out;
}
std::string exec(ssh_session s,const std::string& cmd,const std::string& input,FILE* file=nullptr) {
    Channel c=openChannel(s);check(ssh_channel_request_exec(c.get(),cmd.c_str()),s);
    writeAll(c.get(),input);check(ssh_channel_send_eof(c.get()),s);
    return readReply(s,c.get(),file);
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
    const auto result=readReply(session,channel.get(),nullptr);
    unsigned char digest[EVP_MAX_MD_SIZE];unsigned int size=0;
    require(EVP_DigestFinal_ex(hash.get(),digest,&size)==1 && size==32,"无法校验上传内容");
    std::string hex;const char chars[]="0123456789abcdef";
    for(unsigned i=0;i<size;i++){hex+=chars[digest[i]>>4];hex+=chars[digest[i]&15];}
    return hex+"\n"+result;
}
std::string perform(const std::string& op,const std::vector<std::string>& a) {
    if(op=="upload-progress" || op=="upload-cancel")return uploadControl(op,a.at(0));
    if(op=="abort"){
        abortActiveSocket(a.empty() ? "" : a[0]);
        return "";
    }
    if(op=="generate"||op=="import"){
        std::lock_guard<std::mutex> lock(serial);
        return makeKey(a,op=="import");
    }
    if(op=="probe"||op=="login"||op=="authorize") {
        // Perform blocking TCP/SSH handshake outside the global serial mutex so UI/keepalive checks never stall.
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
        auto next=a.at(6);
        // Unblock any hung I/O on a dead prior socket immediately before acquiring serial.
        abortActiveSocket();
        std::lock_guard<std::mutex> lock(serial);
        reset();
        live=std::move(s);
        owner=next;
        setActiveSocket(ssh_get_fd(live.get()), owner);
        return fp;
    }
    std::lock_guard<std::mutex> lock(serial);
    require(live&&a.at(0)==owner,"SSH 连接已更换或已断开");
    if(op=="close"){reset();return "";}
    if(op=="detach"){
        const std::string& tok = a.at(1);
        if(tok.empty()) closeAllPtys();
        else {
            auto it = ptys.find(tok);
            if(it != ptys.end()) {
                closeChannel(it->second.ch);
                ptys.erase(it);
            }
        }
        return "";
    }
    if(op=="online"){
        if(isSocketLocallyDead(live.get())){reset();return "";}
        return "online";
    }
    if(op=="keepalive"){
        if(isSocketLocallyDead(live.get())){reset();return "";}
        // True 1-RTT SSH protocol liveness probe (no shell spawned); catches silent NAT/Wi-Fi/5G half-open drops in <=4s.
        const long probeTimeout = 4;
        const long normalTimeout = 8;
        ssh_options_set(live.get(), SSH_OPTIONS_TIMEOUT, &probeTimeout);
        Channel probe(ssh_channel_new(live.get()), ssh_channel_free);
        int rc = probe ? ssh_channel_open_session(probe.get()) : SSH_ERROR;
        ssh_options_set(live.get(), SSH_OPTIONS_TIMEOUT, &normalTimeout);
        if(rc != SSH_OK){
            probe.reset();
            reset();
            return "";
        }
        ssh_channel_send_eof(probe.get());
        ssh_channel_close(probe.get());
        probe.reset();
        if(isSocketLocallyDead(live.get())){reset();return "";}
        return "online";
    }
    if(isSocketLocallyDead(live.get())){
        reset();
        throw std::runtime_error("SSH 已断开");
    }
    const uint64_t opGen = abortGen.load(std::memory_order_acquire);
    try {
        if(op=="exec")return exec(live.get(),a.at(1),a.at(2));
        if(op=="upload")return upload(live.get(),a);
        if(op=="download"){
            std::unique_ptr<FILE,decltype(&fclose)> file(fopen(a.at(3).c_str(),"wb"),fclose);
            require(bool(file),"无法创建本地下载缓存");
            setvbuf(file.get(),nullptr,_IOFBF,262144);
            exec(live.get(),a.at(1),a.at(2),file.get());
            require(fflush(file.get())==0,"保存文件失败，请检查可用空间");
            return "";
        }
        if(op=="attach"){
            const std::string& tok = a.at(2);
            auto prev = ptys.find(tok);
            if(prev != ptys.end()){
                closeChannel(prev->second.ch);
                ptys.erase(prev);
            }
            evictOldestPtyIfFull(tok);
            auto c=openChannel(live.get());
            check(ssh_channel_request_pty_size(c.get(),"xterm-256color",110,38),live.get());
            check(ssh_channel_request_exec(c.get(),a.at(1).c_str()),live.get());
            ptys.emplace(tok, PtySlot(std::move(c), ++ptyUseSeq));
            return "";
        }
        if(op=="drain"){
            const std::string& targetTok = a.at(1);
            bool targetWasDead = false;
            bool targetPeerDetached = false;
            std::string deadReport;
            for(auto it = ptys.begin(); it != ptys.end(); ){
                bool peerDetached = false, eof = false;
                drainSlot(it->second, peerDetached, eof);
                if(eof){
                    if(it->first == targetTok){
                        targetWasDead = true;
                        targetPeerDetached = peerDetached;
                    } else {
                        if(!deadReport.empty()) deadReport.push_back('\n');
                        deadReport += it->first + "\t" + (peerDetached ? "detached" : "eof");
                    }
                    closeChannel(it->second.ch);
                    it = ptys.erase(it);
                } else {
                    ++it;
                }
            }
            if(!targetTok.empty()){
                if(targetWasDead){
                    if(targetPeerDetached && !isSocketLocallyDead(live.get())) throw std::runtime_error("PEER_DETACHED");
                    throw std::runtime_error("远端会话已结束或已切换");
                }
                auto active = ptys.find(targetTok);
                require(active != ptys.end() && active->second.ch && !ssh_channel_is_eof(active->second.ch.get()), "远端会话已结束或已切换");
                active->second.lastUsed = ++ptyUseSeq;
            }
            return deadReport;
        }
        if(op=="input"){
            auto it = ptys.find(a.at(1));
            require(it != ptys.end() && it->second.ch && !ssh_channel_is_eof(it->second.ch.get()), "远端会话已结束或已切换");
            it->second.lastUsed = ++ptyUseSeq;
            writeAll(it->second.ch.get(),a.at(2));
            return "";
        }
        throw std::runtime_error("未知传输操作");
    } catch (...) {
        if (live && (isSocketLocallyDead(live.get()) || abortGen.load(std::memory_order_acquire) != opGen)) {
            reset();
        }
        throw;
    }
}
#ifndef CLAUDE_REMOTE_APPLE_BRIDGE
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
#else
} // namespace
#endif
