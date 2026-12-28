/* agdeck-mic – Rekorder für Agent Deck, aufrufbar als arecord, pw-record oder pw-cat.
 *
 * Holt den Ton über einen privaten Unix-Socket direkt vom Mikrofon-Dienst der App (MicHub.java).
 * Kein PulseAudio, kein offener Port, erster Ton nach rund 15 ms statt 320 ms.
 * Kann der Dienst nicht helfen (Wiedergabe, anderes Format, App-Oberfläche ohne Dienst), übernimmt
 * der bisherige PulseAudio-Weg (deck-audio-wrap).
 *
 * Bauen: clang -O2 -Wall -Wextra -fstack-protector-strong -o agdeck-mic agdeck-mic.c && strip agdeck-mic
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#define SHIM_VERSION "1"

static int fallback(char **argv, const char *why) {
  const char *prefix = getenv("PREFIX"), *base = strrchr(argv[0], '/');
  char path[512];
  base = base ? base + 1 : argv[0];
  if (getenv("AGDECK_MIC_DEBUG")) fprintf(stderr, "agdeck-mic: fallback (%s)\n", why);
  if (!prefix || !*prefix) prefix = "/data/data/app.agdeck/files/usr";
  /* pulse/<name> ist ein Verweis auf deck-audio-wrap; der Name entscheidet dort über Aufnahme/Wiedergabe. */
  if (snprintf(path, sizeof path, "%s/libexec/agdeck/pulse/%s", prefix, base) < (int)sizeof path) execv(path, argv);
  fprintf(stderr, "%s: no microphone source available\n", base);
  return 1;
}

static int full_write(int fd, const char *buf, ssize_t n) {
  while (n > 0) {
    ssize_t w = write(fd, buf, (size_t)n);
    if (w < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    buf += w;
    n -= w;
  }
  return 0;
}

static int takes_value(const char *a) {
  static const char *names[] = {"--latency", "--latency-msec", "--target", "--media-role", "--media-type", "--media-category",
                                "--channel-map", "--quality", "--volume", "--device", "--buffer-time", "--period-time",
                                "--buffer-size", "--period-size", "--duration", "--properties", NULL};
  for (int i = 0; names[i]; i++)
    if (!strcmp(a, names[i])) return 1;
  return a[1] && a[1] != '-' && !a[2] && strchr("DBFdP", a[1]) != NULL;
}

int main(int argc, char **argv) {
  const char *base = strrchr(argv[0], '/');
  base = base ? base + 1 : argv[0];
  const int alsa = !strcmp(base, "arecord");
  int rec = alsa || !strcmp(base, "pw-record");
  int s16 = 1, raw = !alsa;
  long rate = 0, channels = 0;
  const char *out = NULL;

  for (int i = 1; i < argc; i++) {
    const char *a = argv[i], *v = i + 1 < argc ? argv[i + 1] : "";
    if (!strcmp(a, "--version")) {
      printf("%s: version 1.2.12 (Agent Deck microphone %s)\n", base, SHIM_VERSION);
      return 0;
    }
    if (!strcmp(a, "--record")) rec = 1;
    else if (!strcmp(a, "--playback") || !strcmp(a, "-p")) rec = 0;
    else if (!strcmp(a, "-r") && !alsa) rec = 1;
    else if (!strcmp(a, "-r") || !strcmp(a, "--rate")) { rate = atol(v); i++; }
    else if (!strncmp(a, "--rate=", 7)) rate = atol(a + 7);
    else if (!strcmp(a, "-c") || !strcmp(a, "--channels")) { channels = atol(v); i++; }
    else if (!strncmp(a, "--channels=", 11)) channels = atol(a + 11);
    else if (!strcmp(a, "-f") || !strcmp(a, "--format")) {
      s16 = !strcasecmp(v, "s16_le") || !strcasecmp(v, "s16") || !strcasecmp(v, "s16le");
      i++;
    }
    else if (!strncmp(a, "--format=", 9)) s16 = !strcasecmp(a + 9, "s16_le") || !strcasecmp(a + 9, "s16") || !strcasecmp(a + 9, "s16le");
    else if (!strcmp(a, "-t") || !strcmp(a, "--file-type")) { raw = !strcmp(v, "raw"); i++; }
    else if (!strcmp(a, "--raw") || !strcmp(a, "-a")) raw = 1;
    else if (!strcmp(a, "-")) out = NULL;
    else if (a[0] != '-') out = a;
    else if (takes_value(a)) i++;
  }
  if (!rec) return fallback(argv, "playback");
  if (!s16 || !raw || rate < 8000 || rate > 48000 || channels != 1) return fallback(argv, "format");

  const char *sock = getenv("AGDECK_MIC_SOCK"), *home = getenv("HOME");
  struct sockaddr_un sa;
  memset(&sa, 0, sizeof sa);
  sa.sun_family = AF_UNIX;
  int n = sock && *sock ? snprintf(sa.sun_path, sizeof sa.sun_path, "%s", sock)
                        : snprintf(sa.sun_path, sizeof sa.sun_path, "%s/.agent-deck/run/mic.sock", home ? home : "");
  if (n < 0 || n >= (int)sizeof sa.sun_path) return fallback(argv, "path");
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0 || connect(fd, (struct sockaddr *)&sa, sizeof sa)) return fallback(argv, strerror(errno));
  struct ucred peer;
  socklen_t peer_len = sizeof peer;
  if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &peer_len) || peer.uid != getuid()) return fallback(argv, "peer uid");

  signal(SIGPIPE, SIG_IGN);
  const int probe = out && !strcmp(out, "/dev/null");
  char hello[128];
  int hello_len = snprintf(hello, sizeof hello, "AGMIC1 %ld 1 %s %s\n", rate, alsa ? "dictation" : "live", probe ? "probe" : "stream");
  if (full_write(fd, hello, hello_len)) return fallback(argv, "hello");
  char line[96];
  size_t len = 0;
  struct pollfd pf = {.fd = fd, .events = POLLIN};
  for (;;) {
    int r = poll(&pf, 1, 1500);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) return fallback(argv, "no answer");
    char c;
    if (read(fd, &c, 1) != 1) return fallback(argv, "closed");
    if (c == '\n') break;
    if (len < sizeof line - 1) line[len++] = c;
  }
  line[len] = 0;
  if (strncmp(line, "OK", 2)) {
    fprintf(stderr, "%s: %s\n", base, line);
    return 1;
  }

  int ofd = STDOUT_FILENO;
  if (out && (ofd = open(out, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600)) < 0) {
    perror(out);
    return 1;
  }
  char buf[8192];
  for (;;) {
    ssize_t r = read(fd, buf, sizeof buf);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) {
      fprintf(stderr, "%s: microphone lost\n", base);
      return 1;
    }
    if (full_write(ofd, buf, r)) return 0;
  }
}
