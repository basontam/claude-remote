#include <node_api.h>
#include <stdbool.h>
#include <string.h>

extern bool installWorkbenchGlass(const void *handle);

static napi_value install(napi_env env, napi_callback_info info) {
    napi_value argument, result;
    size_t count = 1, length = 0;
    void *bytes = NULL, *handle = NULL;
    if (napi_get_cb_info(env, info, &count, &argument, NULL, NULL) == napi_ok &&
        count == 1 && napi_get_buffer_info(env, argument, &bytes, &length) == napi_ok &&
        length == sizeof(handle)) {
        memcpy(&handle, bytes, sizeof(handle));
    }
    napi_get_boolean(env, handle && installWorkbenchGlass(handle), &result);
    return result;
}

NAPI_MODULE_INIT() {
    napi_value fn;
    napi_create_function(env, "install", NAPI_AUTO_LENGTH, install, NULL, &fn);
    return fn;
}
