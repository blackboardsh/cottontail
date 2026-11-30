#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#ifdef FIXTURE_CORE
static void touch(const char *name) {
    FILE *file = fopen(getenv(name), "w");
    if (!file || fputs("ready", file) < 0 || fclose(file) != 0) _exit(70);
}

__attribute__((constructor)) static void core_loaded(void) {
    if (syscall(SYS_gettid) != getpid()) _exit(71);
    void (*starting)(void) = dlsym(RTLD_DEFAULT, "cottontail_test_native_starting");
    if (starting) starting();
    const int explicit_options = getenv("COTTONTAIL_TEST_EXPLICIT_OPTIONS") != NULL;
    const char *names[] = {"JSC_useExplicitResourceManagement", "JSC_useAsyncStackTrace", "JSC_useDFGJIT"};
    for (size_t index = 0; index < sizeof(names) / sizeof(names[0]); index++) {
        const char *value = getenv(names[index]);
        if (explicit_options ? value == NULL || strcmp(value, "false") != 0 : value != NULL) _exit(72);
    }
    touch("COTTONTAIL_TEST_NATIVE_STARTED");
}

int electrobun_core_run_main_thread(const char *identifier, const char *name,
                                   const char *channel, int exit_code) {
    (void)identifier; (void)name; (void)channel; (void)exit_code;
    const struct timespec interval = {.tv_sec = 0, .tv_nsec = 10000000};
    for (int attempt = 0; attempt < 2000; attempt++) {
        if (access(getenv("COTTONTAIL_TEST_SCRIPT_DONE"), F_OK) == 0) {
            const char *status = getenv("COTTONTAIL_TEST_CORE_STATUS");
            return status ? atoi(status) : 0;
        }
        nanosleep(&interval, NULL);
    }
    return 73;
}

const char *electrobun_core_last_error(void) {
    return "Linux startup fixture failure";
}
#else
static int (*real_setenv)(const char *, const char *, int);
static int (*real_unsetenv)(const char *);
static char *(*real_strdup)(const char *);
static const char *failed_copy_source;
static int probe_ready;
static _Atomic int native_started;
static _Atomic int held_once;

static void event(const char *text) {
    size_t length = strlen(text);
    while (length) {
        ssize_t count = write(3, text, length);
        if (count > 0) { text += count; length -= (size_t)count; }
        else if (count < 0 && errno == EINTR) continue;
        else _exit(74);
    }
}

__attribute__((constructor)) static void prepare_probe(void) {
    real_setenv = dlsym(RTLD_NEXT, "setenv");
    real_unsetenv = dlsym(RTLD_NEXT, "unsetenv");
    real_strdup = dlsym(RTLD_NEXT, "strdup");
    if (!real_setenv || !real_unsetenv || !real_strdup) _exit(75);
    if (getenv("COTTONTAIL_TEST_FAIL_OPTION_COPY")) {
        failed_copy_source = getenv("JSC_useExplicitResourceManagement");
    }
    probe_ready = 1;
}

void cottontail_test_native_starting(void) {
    atomic_store(&native_started, 1);
    event("native-start\n");
}

static void option_mutation(const char *name) {
    if (strcmp(name, "JSC_useExplicitResourceManagement") != 0 &&
        strcmp(name, "JSC_useAsyncStackTrace") != 0 &&
        strcmp(name, "JSC_useDFGJIT") != 0 &&
        strcmp(name, "__CF_USER_TEXT_ENCODING") != 0) return;
    if (atomic_load(&native_started)) event("late-option-mutation\n");
    // Pause an actual runtime-thread mutation. The Node controller releases it
    // through a pipe; no timing or test switch is added to production startup.
    if (syscall(SYS_gettid) != getpid() && !atomic_exchange(&held_once, 1)) {
        event("option-held\n");
        char release;
        ssize_t count;
        do { count = read(4, &release, 1); } while (count < 0 && errno == EINTR);
        if (count != 1) _exit(76);
        event("option-released\n");
    }
}

int setenv(const char *name, const char *value, int overwrite) {
    if (!real_setenv) real_setenv = dlsym(RTLD_NEXT, "setenv");
    if (!real_setenv) _exit(75);
    if (probe_ready) option_mutation(name);
    return real_setenv(name, value, overwrite);
}

int unsetenv(const char *name) {
    if (!real_unsetenv) real_unsetenv = dlsym(RTLD_NEXT, "unsetenv");
    if (!real_unsetenv) _exit(75);
    if (probe_ready) option_mutation(name);
    return real_unsetenv(name);
}

char *strdup(const char *source) {
    if (!real_strdup) real_strdup = dlsym(RTLD_NEXT, "strdup");
    if (!real_strdup) _exit(75);
    if (failed_copy_source && source == failed_copy_source) {
        event("option-copy-failed\n");
        return NULL;
    }
    return real_strdup(source);
}
#endif
