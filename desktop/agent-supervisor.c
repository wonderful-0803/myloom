/* Loom's trusted process supervisor. The desktop supplies an executable and
 * fixed arguments. Task data can reach the CLI only after the start gate. */
#ifdef _WIN32
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <userenv.h>
#include <io.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>

#ifndef PROC_THREAD_ATTRIBUTE_JOB_LIST
#define PROC_THREAD_ATTRIBUTE_JOB_LIST ProcThreadAttributeValue(13, FALSE, TRUE, FALSE)
#endif

static unsigned long long started(HANDLE process) {
    FILETIME born, exit, kernel, user;
    if (!GetProcessTimes(process, &born, &exit, &kernel, &user)) return 0;
    return ((unsigned long long)born.dwHighDateTime << 32) | born.dwLowDateTime;
}

static HANDLE live_process(DWORD pid) {
    return OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
}

/* Inverse of the Windows C runtime argument parser. Do not invoke cmd.exe. */
static wchar_t *command_line(int argc, wchar_t **argv) {
    size_t length = 1;
    for (int i = 0; i < argc; ++i) {
        size_t n = wcslen(argv[i]);
        if (n > 16000 || length + 2 * n + 3 > 32767) return NULL;
        length += 2 * n + 3;
    }
    wchar_t *line = calloc(length, sizeof(*line));
    if (!line) return NULL;
    wchar_t *out = line;
    for (int i = 0; i < argc; ++i) {
        if (i) *out++ = L' ';
        *out++ = L'"';
        size_t slashes = 0;
        const wchar_t *in = argv[i];
        for (; *in; ++in) {
            if (*in == L'\\') { ++slashes; continue; }
            size_t n = *in == L'"' ? slashes * 2 + 1 : slashes;
            while (n--) *out++ = L'\\';
            slashes = 0;
            *out++ = *in;
        }
        for (size_t n = slashes * 2; n; --n) *out++ = L'\\';
        *out++ = L'"';
    }
    return line;
}

struct cancellation { HANDLE input; HANDLE event; };
static DWORD WINAPI wait_for_cancel(void *context) {
    struct cancellation *cancel = context;
    char byte;
    DWORD received;
    ReadFile(cancel->input, &byte, 1, &received, NULL);
    SetEvent(cancel->event);
    return 0;
}

static PSID container_sid(const wchar_t *name, int create) {
    const wchar_t *prefix = L"loom.codex.";
    size_t at = wcslen(prefix);
    if (wcsncmp(name, prefix, at) || wcslen(name + at) != 24
            || wcsspn(name + at, L"0123456789abcdef") != 24) return NULL;
    PSID sid = NULL;
    if (create) {
        HRESULT result = CreateAppContainerProfile(name, L"Loom Codex", L"Loom per-user text worker", NULL, 0, &sid);
        if (SUCCEEDED(result)) return sid;
        if (result != HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS)) return NULL;
    }
    return SUCCEEDED(DeriveAppContainerSidFromAppContainerName(name, &sid)) ? sid : NULL;
}

static int supervise(int argc, wchar_t **argv, const wchar_t *container) {
    HANDLE parent = live_process(wcstoul(argv[0], NULL, 10));
    unsigned long long parent_start = _wcstoui64(argv[1], NULL, 10);
    if (!parent || !parent_start || started(parent) != parent_start) return 1;
    HANDLE handles[] = { GetStdHandle(STD_INPUT_HANDLE), GetStdHandle(STD_OUTPUT_HANDLE), GetStdHandle(STD_ERROR_HANDLE) };
    struct cancellation cancel = { (HANDLE)_get_osfhandle(3), CreateEventW(NULL, TRUE, FALSE, NULL) };
    if (cancel.input == INVALID_HANDLE_VALUE || !cancel.event) return 1;
    HANDLE listener = CreateThread(NULL, 0, wait_for_cancel, &cancel, 0, NULL);
    if (!listener) return 1;
    char gate;
    DWORD count;
    if (!ReadFile(handles[0], &gate, 1, &count, NULL) || count != 1 || gate != 'L'
            || WaitForSingleObject(cancel.event, 0) != WAIT_TIMEOUT
            || WaitForSingleObject(parent, 0) != WAIT_TIMEOUT) return 1;

    HANDLE job = CreateJobObjectW(NULL, NULL);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!job || !SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) return 1;
    SIZE_T bytes = 0;
    DWORD attributes = container ? 4 : 2;
    InitializeProcThreadAttributeList(NULL, attributes, 0, &bytes);
    PPROC_THREAD_ATTRIBUTE_LIST attrs = malloc(bytes);
    if (!attrs || !InitializeProcThreadAttributeList(attrs, attributes, 0, &bytes)) return 1;
    for (size_t i = 0; i < 3; ++i) {
        if (!SetHandleInformation(handles[i], HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) return 1;
    }
    if (!UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, sizeof(handles), NULL, NULL)
            || !UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, &job, sizeof(job), NULL, NULL)) return 1;
    SECURITY_CAPABILITIES security = {0};
    DWORD package_policy = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT;
    if (container) {
        security.AppContainerSid = container_sid(container, 1);
        if (!security.AppContainerSid || !UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
            &security, sizeof(security), NULL, NULL) || !UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY,
            &package_policy, sizeof(package_policy), NULL, NULL)) return 1;
    }
    STARTUPINFOEXW si = {0};
    si.StartupInfo.cb = sizeof(si);
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = handles[0];
    si.StartupInfo.hStdOutput = handles[1];
    si.StartupInfo.hStdError = handles[2];
    si.lpAttributeList = attrs;
    PROCESS_INFORMATION pi;
    wchar_t *line = command_line(argc - 2, argv + 2);
    if (!line || !CreateProcessW(argv[2], line, NULL, NULL, TRUE, EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW,
            NULL, NULL, &si.StartupInfo, &pi)) return 1;
    free(line);
    DeleteProcThreadAttributeList(attrs);
    free(attrs);
    CloseHandle(pi.hThread);
    HANDLE watched[] = { pi.hProcess, parent, cancel.event };
    DWORD event = WaitForMultipleObjects(3, watched, FALSE, INFINITE), result = 1;
    if (event == WAIT_OBJECT_0) GetExitCodeProcess(pi.hProcess, &result);
    TerminateJobObject(job, 1);
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting = {0};
    for (;;) {
        if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &accounting, sizeof(accounting), NULL)) return 1;
        if (!accounting.ActiveProcesses) break;
        Sleep(10);
    }
    return (int)result;
}

static TOKEN_USER *current_user(void) {
    HANDLE token;
    DWORD size = 0;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return NULL;
    GetTokenInformation(token, TokenUser, NULL, 0, &size);
    TOKEN_USER *user = size ? malloc(size) : NULL;
    if (user && !GetTokenInformation(token, TokenUser, user, size, &size)) { free(user); user = NULL; }
    CloseHandle(token);
    return user;
}

/* Verify the file as opened and stream only the current user's Codex file login. */
static int read_login(const wchar_t *path) {
    HANDLE file = CreateFileW(path, GENERIC_READ | READ_CONTROL, FILE_SHARE_READ, NULL, OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    BY_HANDLE_FILE_INFORMATION info;
    if (file == INVALID_HANDLE_VALUE || !GetFileInformationByHandle(file, &info)
            || info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)
            || info.nNumberOfLinks != 1 || info.nFileSizeHigh || !info.nFileSizeLow || info.nFileSizeLow > 65536) return 1;

    TOKEN_USER *user = current_user();
    if (!user) return 1;
    PSID owner = NULL;
    PACL acl = NULL;
    PSECURITY_DESCRIPTOR descriptor = NULL;
    if (GetSecurityInfo(file, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &owner, NULL, &acl, NULL, &descriptor) != ERROR_SUCCESS
            || !owner || !EqualSid(owner, user->User.Sid) || !acl) return 1;
    for (DWORD i = 0; i < acl->AceCount; ++i) {
        ACE_HEADER *header;
        if (!GetAce(acl, i, (LPVOID *)&header)) return 1;
        if ((header->AceFlags & INHERIT_ONLY_ACE) || header->AceType == ACCESS_DENIED_ACE_TYPE) continue;
        if (header->AceType != ACCESS_ALLOWED_ACE_TYPE) return 1;
        PSID sid = &((ACCESS_ALLOWED_ACE *)header)->SidStart;
        if (!EqualSid(sid, user->User.Sid) && !IsWellKnownSid(sid, WinLocalSystemSid)
                && !IsWellKnownSid(sid, WinBuiltinAdministratorsSid)) return 1;
    }
    LocalFree(descriptor);
    free(user);
    char buffer[65537];
    DWORD received = 0, written = 0;
    BOOL ok = ReadFile(file, buffer, sizeof(buffer), &received, NULL) && received == info.nFileSizeLow
        && WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), buffer, received, &written, NULL) && written == received;
    SecureZeroMemory(buffer, sizeof(buffer));
    CloseHandle(file);
    return ok ? 0 : 1;
}

/* The install script places narrow firewall rules first. Preserve every other
 * AppContainer's configuration when adding or removing this device's SID. */
static int configure_loopback(const wchar_t *name, int enable) {
    PSID sid = container_sid(name, 0);
    HMODULE firewall = LoadLibraryExW(L"FirewallAPI.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!sid || !firewall) return 1;
    typedef DWORD (WINAPI *get_config)(DWORD *, PSID_AND_ATTRIBUTES *);
    typedef DWORD (WINAPI *set_config)(DWORD, PSID_AND_ATTRIBUTES);
    get_config get = (get_config)(void *)GetProcAddress(firewall, "NetworkIsolationGetAppContainerConfig");
    set_config set = (set_config)(void *)GetProcAddress(firewall, "NetworkIsolationSetAppContainerConfig");
    DWORD size = 0;
    PSID_AND_ATTRIBUTES existing = NULL;
    if (!get || !set || get(&size, &existing) != ERROR_SUCCESS || size > 65536) return 1;
    PSID_AND_ATTRIBUTES next = calloc(size + 1, sizeof(*next));
    if (!next) return 1;
    DWORD count = 0;
    for (DWORD i = 0; i < size; ++i) {
        if (!EqualSid(existing[i].Sid, sid)) next[count++] = existing[i];
    }
    if (enable) next[count++].Sid = sid;
    return set(count, next) == ERROR_SUCCESS ? 0 : 1;
}

/* A local listener is already waiting for each test. A blocked connect can
 * time out on Windows, so check both address families without long waits. */
static int reaches_loopback(int family, unsigned short port) {
    if (!port) return 1;
    SOCKET fd = socket(family, SOCK_STREAM, IPPROTO_TCP);
    if (fd == INVALID_SOCKET) return 1;
    u_long nonblocking = 1;
    int reached = 1;
    if (ioctlsocket(fd, FIONBIO, &nonblocking) == 0) {
        struct sockaddr_in v4 = {0};
        struct sockaddr_in6 v6 = {0};
        v4.sin_family = AF_INET;
        v4.sin_port = htons(port);
        v4.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        v6.sin6_family = AF_INET6;
        v6.sin6_port = htons(port);
        v6.sin6_addr.u.Byte[15] = 1;
        int status = family == AF_INET ? connect(fd, (struct sockaddr *)&v4, sizeof(v4))
            : connect(fd, (struct sockaddr *)&v6, sizeof(v6));
        reached = status == 0;
        if (status == SOCKET_ERROR && WSAGetLastError() == WSAEWOULDBLOCK) {
            fd_set writable;
            struct timeval limit = {1, 0};
            FD_ZERO(&writable);
            FD_SET(fd, &writable);
            reached = select(0, NULL, &writable, NULL, &limit) != 0;
        }
    }
    closesocket(fd);
    return reached;
}

static int probe(const wchar_t *file, unsigned short v4, unsigned short v6) {
    HANDLE access = CreateFileW(file, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (access != INVALID_HANDLE_VALUE) { CloseHandle(access); return 1; }
    WSADATA wsa;
    if (WSAStartup(MAKEWORD(2, 2), &wsa)) return 1;
    int reached = reaches_loopback(AF_INET, v4) || reaches_loopback(AF_INET6, v6);
    WSACleanup();
    return reached;
}

int wmain(int argc, wchar_t **argv) {
    if (argc == 2 && !wcscmp(argv[1], L"clock")) {
        printf("%llu\n", GetTickCount64()); return 0;
    }
    if (argc == 3 && !wcscmp(argv[1], L"identity")) {
        HANDLE process = live_process(wcstoul(argv[2], NULL, 10));
        if (!process) return GetLastError() == ERROR_INVALID_PARAMETER ? 3 : 1;
        if (WaitForSingleObject(process, 0) == WAIT_OBJECT_0) return 3;
        unsigned long long stamp = started(process);
        if (!stamp) return 1;
        printf("%llu\n", stamp); return 0;
    }
    if (argc == 3 && !wcscmp(argv[1], L"read-login")) return read_login(argv[2]);
    if (argc == 5 && !wcscmp(argv[1], L"probe")) return probe(argv[2],
        (unsigned short)wcstoul(argv[3], NULL, 10), (unsigned short)wcstoul(argv[4], NULL, 10));
    if (argc == 2 && !wcscmp(argv[1], L"user-sid")) {
        TOKEN_USER *user = current_user();
        wchar_t *text = NULL;
        if (!user || !ConvertSidToStringSidW(user->User.Sid, &text)) return 1;
        wprintf(L"%ls\n", text); return 0;
    }
    if (argc == 3 && !wcscmp(argv[1], L"app-sid")) {
        PSID sid = container_sid(argv[2], 0);
        wchar_t *text = NULL;
        if (!sid || !ConvertSidToStringSidW(sid, &text)) return 1;
        wprintf(L"%ls\n", text); return 0;
    }
    if (argc == 3 && !wcscmp(argv[1], L"allow-loopback")) return configure_loopback(argv[2], 1);
    if (argc == 3 && !wcscmp(argv[1], L"remove-loopback")) return configure_loopback(argv[2], 0);
    if (argc >= 5 && !wcscmp(argv[1], L"run")) return supervise(argc - 2, argv + 2, NULL);
    if (argc >= 6 && !wcscmp(argv[1], L"run-container")) return supervise(argc - 3, argv + 3, argv[2]);
    return 1;
}
#elif defined(__APPLE__)
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <mach/kern_return.h>
#include <mach/mach_time.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/event.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static unsigned long long started(pid_t pid) {
    struct proc_bsdinfo info;
    int size = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info));
    return size == (int)sizeof(info) ? (unsigned long long)info.pbi_start_tvsec * 1000000 + info.pbi_start_tvusec : 0;
}

static void kill_group(pid_t child) {
    kill(-child, SIGKILL);
    const struct timespec retry = { .tv_nsec = 10000000 };
    while (kill(-child, 0) == 0 || errno == EPERM) nanosleep(&retry, NULL);
}

/* Arm a second watcher before the CLI starts. If the supervisor itself is
 * terminated, this watcher still holds the worker group until it is gone. */
static void watch_supervisor(pid_t supervisor, pid_t child, int ready) {
    int queue = kqueue();
    struct kevent event;
    EV_SET(&event, supervisor, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, NULL);
    if (queue < 0 || kevent(queue, &event, 1, NULL, 0, NULL) < 0 || write(ready, "L", 1) != 1) _exit(1);
    close(ready);
    while (kevent(queue, NULL, 0, &event, 1, NULL) < 0 && errno == EINTR) {}
    kill_group(child);
    _exit(0);
}

static int supervise(char **argv) {
    pid_t parent = (pid_t)strtol(argv[0], NULL, 10);
    unsigned long long parent_start = strtoull(argv[1], NULL, 10);
    if (!parent_start || started(parent) != parent_start) return 1;
    int queue = kqueue();
    struct kevent changes[2], event;
    EV_SET(&changes[0], parent, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, NULL);
    EV_SET(&changes[1], 3, EVFILT_READ, EV_ADD | EV_ONESHOT, 0, 0, NULL);
    if (queue < 0 || kevent(queue, changes, 2, NULL, 0, NULL) < 0) return 1;
    char gate;
    if (read(STDIN_FILENO, &gate, 1) != 1 || gate != 'L' || started(parent) != parent_start) return 1;

    int arm[2], ready[2];
    if (pipe(arm) != 0 || pipe(ready) != 0) return 1;
    pid_t supervisor = getpid(), child = fork();
    if (child < 0) return 1;
    if (child == 0) {
        if (setpgid(0, 0) != 0) _exit(1);
        close(arm[1]);
        close(ready[0]);
        close(ready[1]);
        close(3);
        close(queue);
        if (read(arm[0], &gate, 1) != 1 || gate != 'L') _exit(1);
        close(arm[0]);
        execv(argv[2], argv + 2);
        _exit(1);
    }
    (void)setpgid(child, child);
    close(arm[0]);
    pid_t watcher = fork();
    if (watcher == 0) {
        close(arm[1]);
        close(ready[0]);
        close(3);
        close(queue);
        close(STDIN_FILENO);
        watch_supervisor(supervisor, child, ready[1]);
    }
    close(ready[1]);
    /* Keep cancellation observable while waiting for the worker and watcher. */
    int armed = watcher > 0 && read(ready[0], &gate, 1) == 1 && gate == 'L';
    close(ready[0]);
    EV_SET(&changes[0], child, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, NULL);
    if (armed && kevent(queue, changes, 1, NULL, 0, NULL) == 0 && write(arm[1], "L", 1) == 1) {
        close(arm[1]);
        while (kevent(queue, NULL, 0, &event, 1, NULL) < 0 && errno == EINTR) {}
    } else close(arm[1]);
    kill(-child, SIGKILL);
    int status = 0;
    pid_t exited;
    do { exited = waitpid(child, &status, 0); } while (exited < 0 && errno == EINTR);
    kill_group(child);
    if (watcher > 0) {
        kill(watcher, SIGKILL);
        while (waitpid(watcher, NULL, 0) < 0 && errno == EINTR) {}
    }
    return exited == child && WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}

static int reaches_loopback(int family, unsigned short port) {
    if (!port) return 1;
    int fd = socket(family, SOCK_STREAM, 0);
    if (fd < 0) return errno != EPERM && errno != EACCES;
    struct sockaddr_in v4 = { .sin_family = AF_INET, .sin_port = htons(port), .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
    struct sockaddr_in6 v6 = { .sin6_family = AF_INET6, .sin6_port = htons(port), .sin6_addr = IN6ADDR_LOOPBACK_INIT };
    int result = family == AF_INET ? connect(fd, (struct sockaddr *)&v4, sizeof(v4))
        : connect(fd, (struct sockaddr *)&v6, sizeof(v6));
    close(fd);
    return result == 0;
}

static int probe(const char *file, unsigned short v4, unsigned short v6) {
    int access = open(file, O_RDONLY);
    if (access >= 0) { close(access); return 1; }
    return reaches_loopback(AF_INET, v4) || reaches_loopback(AF_INET6, v6);
}

int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "clock")) {
        mach_timebase_info_data_t ratio;
        if (mach_timebase_info(&ratio) != KERN_SUCCESS || !ratio.denom) return 1;
        printf("%.0Lf\n", (long double)mach_continuous_time() * ratio.numer / ratio.denom / 1000000);
        return 0;
    }
    if (argc == 3 && !strcmp(argv[1], "identity")) {
        pid_t pid = (pid_t)strtol(argv[2], NULL, 10);
        unsigned long long stamp = started(pid);
        if (!stamp) return kill(pid, 0) < 0 && errno == ESRCH ? 3 : 1;
        printf("%llu\n", stamp); return 0;
    }
    if (argc == 5 && !strcmp(argv[1], "probe")) return probe(argv[2],
        (unsigned short)strtoul(argv[3], NULL, 10), (unsigned short)strtoul(argv[4], NULL, 10));
    if (argc >= 5 && !strcmp(argv[1], "run")) return supervise(argv + 2);
    return 1;
}
#endif
