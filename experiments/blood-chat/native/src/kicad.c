// Runs `kicad-cli api-server`, one for the board and one for the schematic, and now and then a `kicad-cli pcb export`
// that makes the 3D model and ends. `boards.blood` declares these calls.
// Each engine gets a new private folder for its socket, log and plots. A small shell beside it waits on a
// pipe that only this app holds open, so the engine and the folder also go when the app crashes or is killed.
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

typedef struct { pid_t engine, guard; int line; char dir[80]; } Slot;
enum { EXPORT = 2, SLOTS = 3 };
static Slot g_slots[SLOTS];
static char g_error[256];

static const char GUARD[] =
    "trap '' INT TERM HUP; read -r word; "
    "if [ \"$word\" != stopped ]; then kill -TERM \"$1\"; n=0; "
    "while kill -0 \"$1\" 2>/dev/null && [ $n -lt 20 ]; do sleep 0.1; n=$((n+1)); done; kill -KILL \"$1\"; fi 2>/dev/null; "
    "rm -rf -- \"$2\"";

static uint32_t failed(const char *what, int code) {
    snprintf(g_error, sizeof g_error, "%s: %s", what, strerror(code));
    return 0;
}

static int copied(char *to, size_t cap, const uint8_t *from, size_t len) {
    if (len == 0 || len >= cap || memchr(from, 0, len)) return 0;
    memcpy(to, from, len);
    to[len] = 0;
    return 1;
}

/// In a group of its own, so that Ctrl-C in the terminal reaches only the app, and with no inherited files.
static int spawn(pid_t *pid, char *const argv[], const char *in, int in_fd, const char *out) {
    posix_spawn_file_actions_t files;
    posix_spawnattr_t attr;
    posix_spawn_file_actions_init(&files);
    posix_spawnattr_init(&attr);
    if (in) posix_spawn_file_actions_addopen(&files, 0, in, O_RDONLY, 0);
    else posix_spawn_file_actions_adddup2(&files, in_fd, 0);
    posix_spawn_file_actions_addopen(&files, 1, out, O_WRONLY | O_CREAT | O_APPEND, 0600);
    posix_spawn_file_actions_adddup2(&files, 1, 2);
    sigset_t none, usual;
    sigemptyset(&none);
    sigemptyset(&usual);
    sigaddset(&usual, SIGINT); sigaddset(&usual, SIGTERM); sigaddset(&usual, SIGPIPE);
    posix_spawnattr_setsigmask(&attr, &none);
    posix_spawnattr_setsigdefault(&attr, &usual);
    posix_spawnattr_setpgroup(&attr, 0);
    posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_CLOEXEC_DEFAULT);
    int code = posix_spawn(pid, argv[0], &files, &attr, argv, environ);
    posix_spawn_file_actions_destroy(&files);
    posix_spawnattr_destroy(&attr);
    return code;
}

static void stop_engine(pid_t pid) {
    if (pid <= 0) return;
    kill(pid, SIGTERM);
    for (int n = 0; n < 200; n++) {
        if (waitpid(pid, NULL, WNOHANG) != 0) return;
        usleep(10000);
    }
    kill(pid, SIGKILL);
    waitpid(pid, NULL, 0);
}

void fabengine_stop(uint32_t which) {
    if (which >= SLOTS) return;
    Slot *s = &g_slots[which];
    stop_engine(s->engine);
    if (s->guard > 0) {
        // Without this word the guard would signal a process number that may belong to someone else by now.
        (void)!write(s->line, "stopped\n", 8);
        close(s->line);
        waitpid(s->guard, NULL, 0);
    }
    memset(s, 0, sizeof *s);
}

/// Makes the slot's private folder.
static uint32_t make_folder(Slot *s) {
    // A socket's path has to be short, and the user's own temporary folder may not be.
    const char *tmp = getenv("TMPDIR");
    int n = snprintf(s->dir, sizeof s->dir, "%s/fabchat-kicad-XXXXXX", tmp && *tmp ? tmp : "/tmp");
    if (n >= (int)sizeof s->dir) snprintf(s->dir, sizeof s->dir, "/tmp/fabchat-kicad-XXXXXX");
    if (mkdtemp(s->dir)) return 1;
    int code = errno;
    memset(s, 0, sizeof *s);
    return failed("No temporary folder", code);
}

/// Starts `argv` in the slot's folder with a guard beside it. Returns 0 when that fails.
static uint32_t launch(Slot *s, char *const argv[]) {
    char log[120], pid[16];
    snprintf(log, sizeof log, "%s/kicad.log", s->dir);
    int ends[2];
    if (pipe(ends) != 0) { int code = errno; rmdir(s->dir); memset(s, 0, sizeof *s); return failed("No pipe", code); }
    fcntl(ends[0], F_SETFD, FD_CLOEXEC);
    fcntl(ends[1], F_SETFD, FD_CLOEXEC);
    fcntl(ends[1], F_SETNOSIGPIPE, 1);
    s->line = ends[1];
    int code = spawn(&s->engine, argv, "/dev/null", -1, log);
    if (code == 0) {
        snprintf(pid, sizeof pid, "%d", s->engine);
        char *guard[] = {"/bin/sh", "-c", (char *)GUARD, "sh", pid, s->dir, NULL};
        code = spawn(&s->guard, guard, NULL, ends[0], "/dev/null");
    } else s->engine = 0;
    close(ends[0]);
    if (code == 0) return 1;
    // Nobody guards the folder, so it goes here. Only the log and the socket can be in it.
    s->guard = 0;
    stop_engine(s->engine);
    close(s->line);
    char sock[120];
    snprintf(sock, sizeof sock, "%s/api.sock", s->dir);
    unlink(log); unlink(sock);
    rmdir(s->dir);
    memset(s, 0, sizeof *s);
    return failed("KiCad did not start", code);
}

/// Starts the engine for one file. Returns 0 when that fails, and `fabengine_error` says why.
uint32_t fabengine_start(uint32_t which, const uint8_t *cli, size_t cli_len, const uint8_t *file, size_t file_len) {
    char tool[1024], path[1024], sock[120];
    if (which >= EXPORT || !copied(tool, sizeof tool, cli, cli_len) || !copied(path, sizeof path, file, file_len)) return failed("The path cannot be used", EINVAL);
    fabengine_stop(which);
    if (access(tool, X_OK) != 0) return failed("KiCad is not there", errno);
    if (access(path, R_OK) != 0) return failed("This project has no such file", errno);
    Slot *s = &g_slots[which];
    if (!make_folder(s)) return 0;
    snprintf(sock, sizeof sock, "%s/api.sock", s->dir);
    char *engine[] = {tool, "api-server", path, "--socket", sock, NULL};
    return launch(s, engine);
}

/// Starts making `model.glb` from a board file, in a folder of its own. `project` is where the board's own 3D parts are.
/// KiCad needs a lot of memory for this, and all of it goes back when this process ends.
uint32_t fabengine_export(const uint8_t *cli, size_t cli_len, const uint8_t *file, size_t file_len, const uint8_t *project, size_t project_len) {
    char tool[1024], path[1024], home[1100] = "KIPRJMOD=", out[120];
    if (!copied(tool, sizeof tool, cli, cli_len) || !copied(path, sizeof path, file, file_len) || !copied(home + 9, 1024, project, project_len)) return failed("The path cannot be used", EINVAL);
    fabengine_stop(EXPORT);
    Slot *s = &g_slots[EXPORT];
    if (!make_folder(s)) return 0;
    snprintf(out, sizeof out, "%s/model.glb", s->dir);
    // The same picture as the app's own 3D view, see `exportGlb` in packages/kicad/src/render.ts.
    char *argv[48] = {tool, "pcb", "export", "glb", "--force", "--subst-models", "--include-pads", "--include-tracks", "--include-zones", "--include-silkscreen", "--include-soldermask", "--no-dnp", "--define-var", home};
    int n = 14;
    // This exporter does not look for the part libraries in the environment by itself.
    char *libraries[8];
    int found = 0;
    for (char **e = environ; *e && found < 8; e++) {
        const char *eq = strchr(*e, '=');
        if (strncmp(*e, "KICAD", 5) != 0 || !eq || eq[1] == 0 || eq - *e < 14 || strncmp(eq - 12, "_3DMODEL_DIR", 12) != 0) continue;
        libraries[found] = *e;
        argv[n++] = "--define-var";
        argv[n++] = libraries[found++];
    }
    argv[n++] = "-o"; argv[n++] = out; argv[n++] = path; argv[n] = NULL;
    return launch(s, argv);
}

/// 0 when nothing was asked, 1 while it works, 2 when it has made a model, 3 when it has not.
uint32_t fabengine_exported(void) {
    Slot *s = &g_slots[EXPORT];
    if (!s->dir[0]) return 0;
    if (s->engine > 0) {
        if (waitpid(s->engine, NULL, WNOHANG) == 0) return 1;
        s->engine = 0;
    }
    char out[120];
    struct stat st;
    snprintf(out, sizeof out, "%s/model.glb", s->dir);
    // KiCad also reports an error when only a part has no 3D file, so what it wrote decides.
    if (stat(out, &st) == 0 && st.st_size > 0) return 2;
    snprintf(g_error, sizeof g_error, "KiCad made no 3D model");
    return 3;
}

/// 0 when it is not running (any more), 1 while it starts, 2 once its socket is there.
uint32_t fabengine_state(uint32_t which) {
    if (which >= EXPORT || g_slots[which].engine <= 0) return 0;
    Slot *s = &g_slots[which];
    if (waitpid(s->engine, NULL, WNOHANG) != 0) { s->engine = 0; snprintf(g_error, sizeof g_error, "KiCad stopped by itself"); return 0; }
    char sock[120];
    snprintf(sock, sizeof sock, "%s/api.sock", s->dir);
    return access(sock, F_OK) == 0 ? 2 : 1;
}

/// The engine's private folder.
uint64_t fabengine_folder(uint32_t which, uint8_t *out, size_t cap) {
    size_t n = which >= SLOTS ? 0 : strlen(g_slots[which].dir);
    if (n == 0 || n > cap) return 0;
    memcpy(out, g_slots[which].dir, n);
    return n;
}

uint64_t fabengine_error(uint8_t *out, size_t cap) {
    size_t n = strlen(g_error);
    if (n > cap) n = cap;
    memcpy(out, g_error, n);
    return n;
}

/// Changes whenever the file does. 0 when it is gone.
uint64_t fabengine_stamp(const uint8_t *file, size_t len) {
    char path[1024];
    struct stat st;
    if (!copied(path, sizeof path, file, len) || stat(path, &st) != 0) return 0;
    return ((uint64_t)st.st_mtimespec.tv_sec * 1000000000u + (uint64_t)st.st_mtimespec.tv_nsec) ^ ((uint64_t)st.st_size << 1);
}
