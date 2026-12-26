// Ponte com as bibliotecas nativas: o Node.js, que roda o motor do KINO, e o mpv, que mostra o vídeo.
#include <android/log.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <jni.h>
#include <unistd.h>

#include <cstdint>
#include <cstdlib>
#include <mutex>
#include <string>
#include <vector>

#define LOG(...) __android_log_print(ANDROID_LOG_INFO, "KINO", __VA_ARGS__)

// Só o que o KINO usa da interface pública do mpv (mpv/client.h) e do FFmpeg.
extern "C" {
struct mpv_handle;
struct mpv_event {
  int event_id;
  int error;
  uint64_t reply_userdata;
  void* data;
};
struct mpv_event_log_message {
  const char* prefix;
  const char* level;
  const char* text;
  int log_level;
};
mpv_handle* mpv_create(void);
int mpv_initialize(mpv_handle*);
void mpv_terminate_destroy(mpv_handle*);
int mpv_set_option(mpv_handle*, const char*, int format, void*);
int mpv_set_option_string(mpv_handle*, const char*, const char*);
int mpv_set_property_string(mpv_handle*, const char*, const char*);
int mpv_command_string(mpv_handle*, const char*);
int mpv_request_log_messages(mpv_handle*, const char*);
mpv_event* mpv_wait_event(mpv_handle*, double);
const char* mpv_error_string(int);
int av_jni_set_java_vm(void* vm, void* log_ctx);
}
constexpr int FORMAT_INT64 = 4;
constexpr int EVENT_SHUTDOWN = 1;
constexpr int EVENT_LOG_MESSAGE = 2;

namespace {
std::mutex guard;
mpv_handle* player = nullptr;
jobject surface = nullptr;
std::string size;

std::vector<std::string> strings(JNIEnv* env, jobjectArray array) {
  std::vector<std::string> list;
  for (jsize i = 0; i < env->GetArrayLength(array); i++) {
    auto item = static_cast<jstring>(env->GetObjectArrayElement(array, i));
    const char* text = env->GetStringUTFChars(item, nullptr);
    list.emplace_back(text);
    env->ReleaseStringUTFChars(item, text);
    env->DeleteLocalRef(item);
  }
  return list;
}

// O que o Node escreveria no terminal vai para um arquivo: se ele fechar por um erro, o motivo fica lá.
void redirectOutput(const char* file) {
  int output = open(file, O_WRONLY | O_CREAT | O_TRUNC, 0600);
  if (output < 0) return;
  dup2(output, STDOUT_FILENO);
  dup2(output, STDERR_FILENO);
  close(output);
}

void showOn(mpv_handle* handle, bool running) {
  auto set = running ? mpv_set_property_string : mpv_set_option_string;
  if (surface) {
    auto window = static_cast<int64_t>(reinterpret_cast<intptr_t>(surface));
    mpv_set_option(handle, "wid", FORMAT_INT64, &window);
    if (!size.empty()) set(handle, "android-surface-size", size.c_str());
    set(handle, "force-window", "yes");
    set(handle, "vo", "gpu");
  } else {
    set(handle, "vo", "null");
    set(handle, "force-window", "no");
    int64_t none = 0;
    mpv_set_option(handle, "wid", FORMAT_INT64, &none);
  }
}
}  // namespace

extern "C" JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM* vm, void*) {
  av_jni_set_java_vm(vm, nullptr);
  return JNI_VERSION_1_6;
}

// Roda o Node até ele terminar. Os módulos nativos do motor procuram nele as funções de que precisam,
// por isso a biblioteca é aberta com os símbolos à vista.
extern "C" JNIEXPORT jint JNICALL Java_io_github_shoowt_kino_Native_runNode(JNIEnv* env, jclass, jobjectArray arguments, jobjectArray settings) {
  for (const auto& entry : strings(env, settings)) {
    auto equals = entry.find('=');
    setenv(entry.substr(0, equals).c_str(), entry.c_str() + equals + 1, 1);
  }
  redirectOutput((std::string(getenv("HOME")) + "/motor.log").c_str());
  void* library = dlopen("libnode.so", RTLD_NOW | RTLD_GLOBAL);
  if (!library) {
    LOG("Node: %s", dlerror());
    return -1;
  }
  auto start = reinterpret_cast<int (*)(int, char**)>(dlsym(library, "_ZN4node5StartEiPPc"));
  if (!start) {
    LOG("Node: %s", dlerror());
    return -1;
  }
  // O Node exige os argumentos em um bloco contínuo de memória.
  auto list = strings(env, arguments);
  size_t total = 0;
  for (const auto& item : list) total += item.size() + 1;
  auto block = static_cast<char*>(calloc(total, 1));
  std::vector<char*> argv;
  for (const auto& item : list) {
    argv.push_back(block);
    block += item.copy(block, item.size()) + 1;
  }
  argv.push_back(nullptr);
  return start(static_cast<int>(list.size()), argv.data());
}

// Um "processo" do mpv: volta quando ele termina.
extern "C" JNIEXPORT jint JNICALL Java_io_github_shoowt_kino_Native_runMpv(JNIEnv* env, jclass, jobjectArray arguments) {
  mpv_handle* handle = mpv_create();
  if (!handle) return 1;
  for (const auto& argument : strings(env, arguments)) {
    std::string option = argument.substr(2), value = "yes";
    auto equals = option.find('=');
    if (equals != std::string::npos) {
      value = option.substr(equals + 1);
      option.resize(equals);
    } else if (option.rfind("no-", 0) == 0) {
      option.erase(0, 3);
      value = "no";
    }
    int status = mpv_set_option_string(handle, option.c_str(), value.c_str());
    if (status < 0) LOG("mpv: %s: %s", option.c_str(), mpv_error_string(status));
  }
  mpv_request_log_messages(handle, "warn");
  {
    std::lock_guard<std::mutex> lock(guard);
    showOn(handle, false);
    int status = mpv_initialize(handle);
    if (status < 0) {
      LOG("mpv: %s", mpv_error_string(status));
      mpv_terminate_destroy(handle);
      return 1;
    }
    player = handle;
  }
  for (;;) {
    mpv_event* event = mpv_wait_event(handle, -1);
    if (event->event_id == EVENT_SHUTDOWN) break;
    if (event->event_id != EVENT_LOG_MESSAGE) continue;
    auto message = static_cast<mpv_event_log_message*>(event->data);
    LOG("mpv [%s] %s", message->prefix, message->text);
  }
  {
    std::lock_guard<std::mutex> lock(guard);
    player = nullptr;
  }
  mpv_terminate_destroy(handle);
  return 0;
}

extern "C" JNIEXPORT void JNICALL Java_io_github_shoowt_kino_Native_quitMpv(JNIEnv*, jclass) {
  std::lock_guard<std::mutex> lock(guard);
  if (player) mpv_command_string(player, "quit");
}

// `next` nulo: a área do vídeo vai sumir, e só depois de voltar daqui o Android pode destruí-la.
extern "C" JNIEXPORT void JNICALL Java_io_github_shoowt_kino_Native_setSurface(JNIEnv* env, jclass, jobject next) {
  std::lock_guard<std::mutex> lock(guard);
  jobject previous = surface;
  surface = next ? env->NewGlobalRef(next) : nullptr;
  if (!surface) size.clear();
  if (player) showOn(player, true);
  if (previous) env->DeleteGlobalRef(previous);
}

extern "C" JNIEXPORT void JNICALL Java_io_github_shoowt_kino_Native_setSurfaceSize(JNIEnv*, jclass, jint width, jint height) {
  std::lock_guard<std::mutex> lock(guard);
  size = std::to_string(width) + "x" + std::to_string(height);
  if (player) mpv_set_property_string(player, "android-surface-size", size.c_str());
}
