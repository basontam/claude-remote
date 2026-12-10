#import "SSHBridge.h"
#define CLAUDE_REMOTE_APPLE_BRIDGE 1
#include "../../harmonyos/entry/src/main/cpp/remote.cpp"

@implementation CRTransport
+ (NSString *)perform:(NSString *)operation arguments:(NSMutableArray<NSString *> *)arguments error:(NSError **)error {
    std::vector<std::string> args;
    try {
        args.reserve(arguments.count);
        for (NSUInteger i = 0; i < arguments.count; ++i) {
            NSString *value = arguments[i];
            args.emplace_back(value.UTF8String, [value lengthOfBytesUsingEncoding:NSUTF8StringEncoding]);
        }
        if ([operation isEqualToString:@"pty-tokens"]) {
            std::lock_guard<std::mutex> lock(serial);
            require(live && args.at(0) == owner, "SSH 连接已更换或已断开");
            NSMutableArray<NSString *> *tokens = [NSMutableArray arrayWithCapacity:ptys.size()];
            for (const auto& entry : ptys) [tokens addObject:[NSString stringWithUTF8String:entry.first.c_str()]];
            return [tokens componentsJoinedByString:@"\n"];
        }
        auto result = perform(operation.UTF8String, args);
        NSString *text = [[NSString alloc] initWithBytes:result.data() length:result.size() encoding:NSUTF8StringEncoding];
        require(text != nil, "服务器返回了无效的 UTF-8 数据");
        return text;
    } catch (const std::exception& e) {
        if (error) *error = [NSError errorWithDomain:@"ClaudeRemote.SSH" code:1
            userInfo:@{NSLocalizedDescriptionKey: [NSString stringWithUTF8String:e.what()] ?: @"SSH 请求失败"}];
        return nil;
    }
}
@end
