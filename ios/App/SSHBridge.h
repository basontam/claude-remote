#import <Foundation/Foundation.h>
#include <zlib.h>

NS_ASSUME_NONNULL_BEGIN
@interface CRTransport : NSObject
+ (nullable NSString *)perform:(NSString *)operation arguments:(NSMutableArray<NSString *> *)arguments
                     error:(NSError **)error;
@end
NS_ASSUME_NONNULL_END
