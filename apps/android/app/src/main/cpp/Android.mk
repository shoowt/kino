LOCAL_PATH := $(call my-dir)
LIBS := $(LOCAL_PATH)/../../../build/kino/jniLibs/$(TARGET_ARCH_ABI)

include $(CLEAR_VARS)
LOCAL_MODULE := mpv
LOCAL_SRC_FILES := $(LIBS)/libmpv.so
include $(PREBUILT_SHARED_LIBRARY)

include $(CLEAR_VARS)
LOCAL_MODULE := avcodec
LOCAL_SRC_FILES := $(LIBS)/libavcodec.so
include $(PREBUILT_SHARED_LIBRARY)

include $(CLEAR_VARS)
LOCAL_MODULE := kino
LOCAL_SRC_FILES := kino.cpp
LOCAL_CPPFLAGS := -std=c++17 -Wall
LOCAL_LDLIBS := -llog -ldl
LOCAL_LDFLAGS := -Wl,--allow-shlib-undefined
LOCAL_SHARED_LIBRARIES := mpv avcodec
include $(BUILD_SHARED_LIBRARY)
