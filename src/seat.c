#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/inotify.h>
#include <sys/signalfd.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

#define PLAN_LIMIT (1024 * 1024)
#define PLAN_TIMEOUT_MS 15000
#define STOP_TIMEOUT_MS 5000

static const char *node, *slug;
static char control[4096], next_file[4200], slice[256], request[64], runtime_dir[64], bus_address[128];
static struct termios cooked, raw;
static int signals = -1;
static long long started_at;
static pid_t agent;
static bool requested;
static char ending[512];
static char fields[256];

static void say(const char *text) {
  size_t length = strlen(text);
  while (length > 0) {
    ssize_t count = write(STDOUT_FILENO, text, length);
    if (count < 0 && errno == EINTR)
      continue;
    if (count <= 0)
      return;
    text += count;
    length -= (size_t)count;
  }
}

static int64_t milliseconds(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return (int64_t)now.tv_sec * 1000 + now.tv_nsec / 1000000;
}

static long long process_start(void) {
  char text[2048];
  FILE *file = fopen("/proc/self/stat", "re");
  if (file == NULL)
    return 0;
  size_t count = fread(text, 1, sizeof text - 1, file);
  fclose(file);
  text[count] = '\0';
  char *cursor = strrchr(text, ')');
  for (int field = 2; cursor != NULL && field < 22; field++)
    cursor = strchr(cursor + 1, ' ');
  return cursor == NULL ? 0 : atoll(cursor + 1);
}

static bool save(const char *phase) {
  char temporary[4200], final[4200];
  snprintf(temporary, sizeof temporary, "%s/seat.tmp", control);
  snprintf(final, sizeof final, "%s/seat", control);
  int file = open(temporary, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC | O_NOFOLLOW, 0600);
  if (file < 0)
    return false;
  bool written = dprintf(file, "pid=%ld\nstart=%lld\nphase=%s\npolicy=1\nrequest=%s\nagent=%ld\n%s", (long)getpid(), started_at,
                         phase, request, (long)agent, fields) > 0;
  close(file);
  return written && rename(temporary, final) == 0;
}

static void encode(const char *text, char *output, size_t size) {
  static const char digits[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  size_t length = strlen(text), used = 0;
  for (size_t i = 0; i < length && used + 5 < size; i += 3) {
    unsigned value = (unsigned)(unsigned char)text[i] << 16;
    if (i + 1 < length)
      value |= (unsigned)(unsigned char)text[i + 1] << 8;
    if (i + 2 < length)
      value |= (unsigned char)text[i + 2];
    output[used++] = digits[value >> 18];
    output[used++] = digits[value >> 12 & 63];
    output[used++] = i + 1 < length ? digits[value >> 6 & 63] : '=';
    output[used++] = i + 2 < length ? digits[value & 63] : '=';
  }
  output[used] = '\0';
}

static void report(const char *message) {
  char encoded[1024], text[1200];
  encode(message, encoded, sizeof encoded);
  snprintf(text, sizeof text, "\033]7501;state=blocked:app=seat:kind=question:msg=%s\033\\", encoded);
  say(text);
}

static void show_empty(void) {
  char text[2048];
  fcntl(STDIN_FILENO, F_SETFL, fcntl(STDIN_FILENO, F_GETFL) & ~O_NONBLOCK);
  tcsetattr(STDIN_FILENO, TCSAFLUSH, &raw);
  say("\033[?1049l\033[?1000l\033[?1002l\033[?1003l\033[?1006l\033[?1004l\033[?2004l\033[<u\033[>4;0m\033[?25h\033[0m");
  snprintf(text, sizeof text, "\033]2;%s\033\\\r\n\033[J席 %s にエージェントがいない（%s）。\r\nここへの入力は捨てる。\r\n"
           "別のペインで hct why %s を実行し、理由と次の操作を確認する。\r\n",
           slug, slug, ending, slug);
  say(text);
  report(ending);
}

static void use_user_bus(void) {
  setenv("XDG_RUNTIME_DIR", runtime_dir, 1);
  setenv("DBUS_SESSION_BUS_ADDRESS", bus_address, 1);
}

static void default_signals(void) {
  sigset_t none;
  for (int number = 1; number < NSIG; number++)
    signal(number, SIG_DFL);
  sigemptyset(&none);
  sigprocmask(SIG_SETMASK, &none, NULL);
}

static void quiet_child(int output, int errors) {
  default_signals();
  setpgid(0, 0);
  int null = open("/dev/null", O_RDWR | O_CLOEXEC);
  if (null < 0)
    _exit(127);
  dup2(null, STDIN_FILENO);
  dup2(output < 0 ? null : output, STDOUT_FILENO);
  dup2(errors < 0 ? null : errors, STDERR_FILENO);
}

static int wait_for(pid_t child, int64_t deadline) {
  int status = -1;
  for (;;) {
    pid_t reaped = waitpid(child, &status, WNOHANG);
    if (reaped == child)
      return status;
    if (reaped < 0 && errno != EINTR)
      return -1;
    if (milliseconds() >= deadline) {
      kill(-child, SIGKILL);
      kill(child, SIGKILL);
      waitpid(child, &status, 0);
      return -1;
    }
    nanosleep(&(struct timespec){.tv_nsec = 10000000}, NULL);
  }
}

static void kill_slice(void) {
  if (slice[0] == '\0')
    return;
  pid_t child = fork();
  if (child == 0) {
    quiet_child(-1, -1);
    use_user_bus();
    execl(SYSTEMD_BIN "/systemctl", "systemctl", "--user", "kill", "--signal=KILL", slice, NULL);
    _exit(127);
  }
  if (child > 0)
    wait_for(child, milliseconds() + STOP_TIMEOUT_MS);
}

static char *read_plan(size_t *size) {
  int output[2], errors[2];
  if (pipe2(output, O_CLOEXEC) != 0)
    return NULL;
  if (pipe2(errors, O_CLOEXEC) != 0) {
    close(output[0]);
    close(output[1]);
    return NULL;
  }
  int64_t deadline = milliseconds() + PLAN_TIMEOUT_MS;
  pid_t child = fork();
  if (child == 0) {
    quiet_child(output[1], errors[1]);
    execl(HCT_BIN, "hct", "seat-plan", node, NULL);
    _exit(127);
  }
  close(output[1]);
  close(errors[1]);
  char *plan = malloc(PLAN_LIMIT + 1);
  char problem[400] = "";
  size_t used = 0, noted = 0;
  bool open_output = plan != NULL && child > 0, open_errors = open_output;
  while (open_output || open_errors) {
    struct pollfd watched[] = {{open_output ? output[0] : -1, POLLIN, 0}, {open_errors ? errors[0] : -1, POLLIN, 0}};
    int64_t left = deadline - milliseconds();
    if (left <= 0 || (poll(watched, 2, (int)left) < 0 && errno != EINTR))
      break;
    if (watched[0].revents != 0) {
      ssize_t count = read(output[0], plan + used, PLAN_LIMIT - used);
      if (count > 0)
        used += (size_t)count;
      else
        open_output = false;
    }
    if (watched[1].revents != 0) {
      char text[400];
      ssize_t count = read(errors[0], text, sizeof text);
      if (count <= 0)
        open_errors = false;
      for (ssize_t i = 0; i < count && noted + 1 < sizeof problem; i++)
        problem[noted++] = text[i];
    }
  }
  close(output[0]);
  close(errors[0]);
  int status = child > 0 ? wait_for(child, deadline) : -1;
  if (plan != NULL && status == 0 && used > 0 && plan[used - 1] == '\0') {
    *size = used;
    return plan;
  }
  free(plan);
  problem[noted] = '\0';
  problem[strcspn(problem, "\r\n")] = '\0';
  snprintf(ending, sizeof ending, "%s", problem[0] == '\0' ? "起動指定を読み取れない" : problem);
  return NULL;
}

static void run_agent(int count, char **words) {
  char *in_slice, *description, self[4096];
  const char *runtime = getenv("XDG_RUNTIME_DIR"), *bus = getenv("DBUS_SESSION_BUS_ADDRESS");
  char *saved_runtime = NULL, *saved_bus = NULL;
  ssize_t length = readlink("/proc/self/exe", self, sizeof self - 1);
  if (length <= 0 || asprintf(&in_slice, "--slice=%s", slice) < 0 || asprintf(&description, "--description=hct: %s", slug) < 0 ||
      asprintf(&saved_runtime, "%s%s", runtime == NULL ? "-" : "=", runtime == NULL ? "" : runtime) < 0 ||
      asprintf(&saved_bus, "%s%s", bus == NULL ? "-" : "=", bus == NULL ? "" : bus) < 0)
    _exit(127);
  self[length] = '\0';
  const char *prefix[] = {"systemd-run", "--user", "--scope", "--quiet", "--collect", "--no-ask-password",
                          "--expand-environment=no", in_slice, description, "--property=OOMPolicy=continue",
                          "--property=TimeoutStopSec=3", "--", self, "enter", slice, saved_runtime, saved_bus};
  size_t fixed = sizeof prefix / sizeof *prefix;
  const char **arguments = calloc(fixed + (size_t)count + 1, sizeof *arguments);
  if (arguments == NULL)
    _exit(127);
  memcpy(arguments, prefix, sizeof prefix);
  memcpy(arguments + fixed, words, (size_t)count * sizeof *words);
  unsetenv("OSC7577_TOKEN");
  setenv("HCT_NODE_SLICE", slice, 1);
  setenv("HCT_SLUG", slug, 1);
  use_user_bus();
  execv(SYSTEMD_BIN "/systemd-run", (char *const *)arguments);
  _exit(127);
}

static void start(void) {
  size_t size = 0;
  fields[0] = '\0';
  agent = 0;
  if (!save("starting"))
    return;
  char *plan = read_plan(&size);
  if (plan == NULL) {
    snprintf(fields, sizeof fields, "failed=1\n");
    save("empty");
    show_empty();
    return;
  }
  size_t count = 0;
  for (size_t i = 0; i < size; i++)
    count += plan[i] == '\0';
  char **words = calloc(count + 1, sizeof *words);
  char *cursor = plan;
  for (size_t i = 0; words != NULL && i < count; i++) {
    words[i] = cursor;
    cursor += strlen(cursor) + 1;
  }
  if (words == NULL || count < 4) {
    free(plan);
    free(words);
    snprintf(ending, sizeof ending, "起動指定を読み取れない");
    snprintf(fields, sizeof fields, "failed=1\n");
    save("empty");
    show_empty();
    return;
  }
  snprintf(request, sizeof request, "%s", words[0]);
  snprintf(slice, sizeof slice, "%s", words[1]);
  tcsetattr(STDIN_FILENO, TCSAFLUSH, &cooked);
  report("エージェントを起動中");
  agent = fork();
  if (agent == 0) {
    signal(SIGTTOU, SIG_IGN);
    setpgid(0, 0);
    tcsetpgrp(STDIN_FILENO, getpid());
    default_signals();
    if (chdir(words[2]) != 0)
      _exit(126);
    run_agent((int)count - 3, words + 3);
  }
  if (agent > 0) {
    setpgid(agent, agent);
    tcsetpgrp(STDIN_FILENO, agent);
    save("running");
  } else {
    agent = 0;
    snprintf(ending, sizeof ending, "プロセスを作れない");
    snprintf(fields, sizeof fields, "failed=1\n");
    save("empty");
    show_empty();
  }
  free(words);
  free(plan);
}

static void collect(void) {
  int status;
  while (agent > 0) {
    pid_t reaped = waitpid(agent, &status, WNOHANG | WUNTRACED);
    if (reaped != agent)
      return;
    if (WIFSTOPPED(status)) {
      tcsetpgrp(STDIN_FILENO, agent);
      kill(-agent, SIGCONT);
      continue;
    }
    agent = 0;
    tcsetpgrp(STDIN_FILENO, getpgrp());
    if (WIFSIGNALED(status)) {
      snprintf(fields, sizeof fields, "signal=%d\n", WTERMSIG(status));
      snprintf(ending, sizeof ending, "シグナル %d で停止", WTERMSIG(status));
    } else {
      snprintf(fields, sizeof fields, "exit=%d\n", WEXITSTATUS(status));
      if (WEXITSTATUS(status) == 125)
        snprintf(ending, sizeof ending, "slice かメモリ上限を確認できず起動しなかった");
      else
        snprintf(ending, sizeof ending, "終了コード %d で終了", WEXITSTATUS(status));
    }
    save("empty");
    show_empty();
  }
}

static bool handle_signals(void) {
  struct signalfd_siginfo info;
  while (read(signals, &info, sizeof info) == sizeof info) {
    switch (info.ssi_signo) {
    case SIGHUP:
    case SIGTERM:
      kill_slice();
      if (agent > 0)
        kill(-agent, SIGKILL);
      return false;
    case SIGUSR1:
      if (agent > 0)
        report("エージェントを起動中");
      break;
    case SIGUSR2:
      if (agent > 0) {
        kill(-agent, SIGKILL);
        kill(agent, SIGKILL);
      }
      break;
    default:
      break;
    }
  }
  collect();
  return true;
}

static void read_changes(int file) {
  char events[8192] __attribute__((aligned(__alignof__(struct inotify_event))));
  for (ssize_t count; (count = read(file, events, sizeof events)) > 0;) {
    for (char *cursor = events; cursor < events + count;) {
      const struct inotify_event *event = (const struct inotify_event *)cursor;
      if ((event->mask & IN_Q_OVERFLOW) != 0 || (event->len > 0 && strcmp(event->name, "next.json") == 0))
        requested = true;
      cursor += sizeof *event + event->len;
    }
  }
}

static bool drain(int file) {
  char discarded[4096];
  ssize_t count = read(file, discarded, sizeof discarded);
  return count > 0 || (count < 0 && (errno == EINTR || errno == EAGAIN));
}

static int run(const char *directory) {
  char lock_file[4200];
  sigset_t watched;
  const int handled[] = {SIGCHLD, SIGHUP, SIGTERM, SIGINT, SIGQUIT, SIGTSTP, SIGUSR1, SIGUSR2};
  node = directory;
  slug = strrchr(directory, '/');
  if (directory[0] != '/' || slug == NULL || slug[1] == '\0' || strlen(directory) > 4000 || !isatty(STDIN_FILENO))
    return 2;
  slug++;
  umask(077);
  snprintf(control, sizeof control, "%s/control", directory);
  snprintf(next_file, sizeof next_file, "%s/next.json", control);
  snprintf(lock_file, sizeof lock_file, "%s/seat.lock", control);
  snprintf(runtime_dir, sizeof runtime_dir, "/run/user/%ld", (long)geteuid());
  snprintf(bus_address, sizeof bus_address, "unix:path=%s/bus", runtime_dir);
  int lock = open(lock_file, O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW, 0600);
  if (lock < 0 || flock(lock, LOCK_EX | LOCK_NB) != 0) {
    fprintf(stderr, "席 %s はすでに動いているか、control/ を使えない\n", slug);
    return 1;
  }

  sigemptyset(&watched);
  for (size_t i = 0; i < sizeof handled / sizeof *handled; i++) {
    signal(handled[i], SIG_DFL);
    sigaddset(&watched, handled[i]);
  }
  signal(SIGTTOU, SIG_IGN);
  signal(SIGTTIN, SIG_IGN);
  signal(SIGPIPE, SIG_IGN);
  sigprocmask(SIG_BLOCK, &watched, NULL);
  signals = signalfd(-1, &watched, SFD_CLOEXEC | SFD_NONBLOCK);
  int changes = inotify_init1(IN_CLOEXEC | IN_NONBLOCK);
  if (signals < 0 || changes < 0 || inotify_add_watch(changes, control, IN_MOVED_TO) < 0 ||
      tcgetattr(STDIN_FILENO, &cooked) != 0)
    return 1;
  raw = cooked;
  raw.c_lflag &= ~(tcflag_t)(ICANON | ECHO | ISIG | IEXTEN);
  raw.c_iflag &= ~(tcflag_t)(IXON | ICRNL);
  raw.c_cc[VMIN] = 1;
  raw.c_cc[VTIME] = 0;
  started_at = process_start();
  snprintf(ending, sizeof ending, "起動の指示を待っている");
  if (!save("empty"))
    return 1;
  show_empty();

  requested = true;
  for (;;) {
    if (agent == 0 && requested) {
      requested = false;
      if (access(next_file, F_OK) == 0)
        start();
    }
    struct pollfd events[] = {{signals, POLLIN, 0}, {agent == 0 ? changes : -1, POLLIN, 0}, {agent == 0 ? STDIN_FILENO : -1, POLLIN, 0}};
    if (poll(events, 3, agent == 0 && requested ? 0 : -1) < 0 && errno != EINTR)
      return 1;
    if (events[2].revents != 0 && !drain(STDIN_FILENO)) {
      kill_slice();
      return 0;
    }
    if (events[1].revents != 0)
      read_changes(changes);
    if (events[0].revents != 0 && !handle_signals())
      return 0;
  }
}

static bool has_memory_limit(char *path) {
  for (char *end = strrchr(path, '/'); end != NULL && end != path; end = strrchr(path, '/')) {
    char file[4300], limit[64] = "";
    snprintf(file, sizeof file, "/sys/fs/cgroup%s/memory.max", path);
    FILE *input = fopen(file, "re");
    if (input != NULL) {
      char *found = fgets(limit, sizeof limit, input);
      fclose(input);
      if (found != NULL && limit[0] >= '0' && limit[0] <= '9')
        return true;
    }
    *end = '\0';
  }
  return false;
}

static void restore(const char *name, const char *saved) {
  if (saved[0] == '=')
    setenv(name, saved + 1, 1);
  else
    unsetenv(name);
}

static int enter(char **words) {
  char line[4096] = "", expected[300];
  FILE *file = fopen("/proc/self/cgroup", "re");
  while (file != NULL && fgets(line, sizeof line, file) != NULL && strncmp(line, "0::", 3) != 0)
    ;
  if (file != NULL)
    fclose(file);
  line[strcspn(line, "\n")] = '\0';
  snprintf(expected, sizeof expected, "/%s/", words[0]);
  if (strncmp(line, "0::", 3) != 0 || strstr(line, expected) == NULL || !has_memory_limit(line + 3)) {
    fprintf(stderr, "エージェント用の slice かメモリ上限を確認できないため起動しない\n");
    return 125;
  }
  restore("XDG_RUNTIME_DIR", words[1]);
  restore("DBUS_SESSION_BUS_ADDRESS", words[2]);
  execv(words[3], words + 3);
  return errno == ENOENT ? 127 : 126;
}

int main(int argc, char **argv) {
  if (argc == 3 && strcmp(argv[1], "run") == 0)
    return run(argv[2]);
  if (argc >= 6 && strcmp(argv[1], "enter") == 0)
    return enter(argv + 2);
  fprintf(stderr, "hct run で起動する\n");
  return 2;
}
