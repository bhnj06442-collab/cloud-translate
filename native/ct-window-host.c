/*
 * 云端翻译 · Windows 原生窗口挂载助手
 *
 * 该进程只操作用户已安装并由云端翻译启动的官方客户端窗口（例如官方 Signal Desktop），
 * 通过标准输入接收一行一条的命令，并在标准输出返回结果：
 *   <id> find <pid>          -> <id> OK <hwnd> <visible> <w> <h> <pid> <main> <title>
 *   <id> findexe <exe-name>
 *   <id> embed <hwnd> <parent> <x> <y> <w> <h> <visible>
 *   <id> ensure <hwnd> <parent> <x> <y> <w> <h> <visible>
 *   <id> move <hwnd> <x> <y> <w> <h>
 *   <id> focus <hwnd> <parent>
 *   <id> show <hwnd> <0|1>
 *   <id> release <hwnd>
 *   <id> close <hwnd>
 *   <id> alive <hwnd>
 *   <id> pid <hwnd>
 *   <id> ping
 * 坐标为父窗口客户区的物理像素。
 */
#define WIN32_LEAN_AND_MEAN
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

#define MAX_SAVED 64

typedef struct {
  HWND hwnd;
  LONG_PTR style;
  LONG_PTR exstyle;
} SavedStyle;

static SavedStyle g_saved[MAX_SAVED];

static void enable_dpi_awareness(void) {
  HMODULE user32 = GetModuleHandleW(L"user32.dll");
  typedef BOOL(WINAPI * SetCtx)(HANDLE);
  SetCtx set_ctx = user32 ? (SetCtx)(void *)GetProcAddress(user32, "SetProcessDpiAwarenessContext") : NULL;
  /* DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 == (HANDLE)-4 */
  if (set_ctx && set_ctx((HANDLE)(LONG_PTR)-4)) return;
  SetProcessDPIAware();
}

static HWND parse_hwnd(const char *text) {
  if (!text) return NULL;
  return (HWND)(UINT_PTR)_strtoui64(text, NULL, 10);
}

static void save_style(HWND hwnd) {
  int i;
  for (i = 0; i < MAX_SAVED; i++) if (g_saved[i].hwnd == hwnd) return;
  for (i = 0; i < MAX_SAVED; i++) {
    if (!g_saved[i].hwnd || !IsWindow(g_saved[i].hwnd)) {
      g_saved[i].hwnd = hwnd;
      g_saved[i].style = GetWindowLongPtrW(hwnd, GWL_STYLE);
      g_saved[i].exstyle = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
      return;
    }
  }
}

static SavedStyle *find_saved(HWND hwnd) {
  int i;
  for (i = 0; i < MAX_SAVED; i++) if (g_saved[i].hwnd == hwnd) return &g_saved[i];
  return NULL;
}

static const LONG_PTR STRIP_STYLE = WS_POPUP | WS_CAPTION | WS_THICKFRAME | WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_BORDER | WS_DLGFRAME;
static const LONG_PTR STRIP_EXSTYLE = WS_EX_APPWINDOW | WS_EX_WINDOWEDGE | WS_EX_CLIENTEDGE | WS_EX_DLGMODALFRAME | WS_EX_STATICEDGE | WS_EX_TOPMOST;

static int style_is_embedded(HWND hwnd) {
  LONG_PTR style = GetWindowLongPtrW(hwnd, GWL_STYLE);
  return (style & WS_CHILD) && !(style & STRIP_STYLE);
}

static void apply_child_style(HWND hwnd) {
  LONG_PTR style = GetWindowLongPtrW(hwnd, GWL_STYLE);
  LONG_PTR exstyle = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
  style = (style & ~STRIP_STYLE) | WS_CHILD | WS_CLIPSIBLINGS | WS_CLIPCHILDREN;
  exstyle = exstyle & ~STRIP_EXSTYLE;
  SetWindowLongPtrW(hwnd, GWL_STYLE, style);
  SetWindowLongPtrW(hwnd, GWL_EXSTYLE, exstyle);
}

static void place(HWND hwnd, int x, int y, int w, int h, int visible, UINT extra) {
  UINT flags = SWP_NOACTIVATE | SWP_NOOWNERZORDER | extra;
  flags |= visible ? SWP_SHOWWINDOW : SWP_HIDEWINDOW;
  if (w < 1) w = 1;
  if (h < 1) h = 1;
  SetWindowPos(hwnd, HWND_TOP, x, y, w, h, flags);
}

static int embed_window(HWND hwnd, HWND parent, int x, int y, int w, int h, int visible) {
  if (!IsWindow(hwnd) || !IsWindow(parent)) return 0;
  save_style(hwnd);
  if (IsZoomed(hwnd) || IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
  /* 父窗口裁剪子窗口区域，避免父窗口重绘覆盖官方客户端画面。 */
  SetWindowLongPtrW(parent, GWL_STYLE, GetWindowLongPtrW(parent, GWL_STYLE) | WS_CLIPCHILDREN);
  apply_child_style(hwnd);
  SetParent(hwnd, parent);
  apply_child_style(hwnd);
  place(hwnd, x, y, w, h, visible, SWP_FRAMECHANGED);
  return GetParent(hwnd) == parent;
}

typedef struct {
  DWORD pid;
  const wchar_t *exe;
  HWND best;
  LONG best_area;
  int best_visible;
  int best_main;
  int best_w;
  int best_h;
  wchar_t title[256];
} FindState;

static int process_exe_matches(DWORD pid, const wchar_t *exe) {
  HANDLE process;
  wchar_t path[MAX_PATH * 2];
  DWORD size = (DWORD)(sizeof(path) / sizeof(path[0]));
  const wchar_t *name;
  int ok = 0;
  process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!process) return 0;
  if (QueryFullProcessImageNameW(process, 0, path, &size)) {
    name = wcsrchr(path, L'\\');
    name = name ? name + 1 : path;
    ok = _wcsicmp(name, exe) == 0;
  }
  CloseHandle(process);
  return ok;
}

static BOOL CALLBACK enum_proc(HWND hwnd, LPARAM lparam) {
  FindState *state = (FindState *)lparam;
  DWORD pid = 0;
  wchar_t cls[128];
  RECT rect;
  LONG area;
  LONG_PTR style;
  int visible, w, h, is_main, better;
  GetWindowThreadProcessId(hwnd, &pid);
  if (state->pid && pid != state->pid) return TRUE;
  if (GetWindow(hwnd, GW_OWNER)) return TRUE;
  if (!GetClassNameW(hwnd, cls, 128)) return TRUE;
  if (wcsncmp(cls, L"Chrome_WidgetWin_1", 18) != 0) return TRUE;
  if (!GetWindowRect(hwnd, &rect)) return TRUE;
  w = rect.right - rect.left;
  h = rect.bottom - rect.top;
  if (w < 200 || h < 150) return TRUE;
  visible = IsWindowVisible(hwnd) ? 1 : 0;
  if (state->exe) {
    if (!visible) return TRUE;
    if (!process_exe_matches(pid, state->exe)) return TRUE;
  }
  /* Signal 的加载窗口不可调整大小；主窗口带有可调整边框和最大化按钮，已挂载窗口带 WS_CHILD。 */
  style = GetWindowLongPtrW(hwnd, GWL_STYLE);
  is_main = ((style & WS_CHILD) || ((style & WS_THICKFRAME) && (style & WS_MAXIMIZEBOX))) ? 1 : 0;
  area = (LONG)w * (LONG)h;
  if (!state->best) better = 1;
  else if (is_main != state->best_main) better = is_main > state->best_main;
  else better = area > state->best_area || (visible && !state->best_visible && area >= state->best_area / 2);
  if (better) {
    state->best = hwnd;
    state->best_area = area;
    state->best_visible = visible;
    state->best_main = is_main;
    state->best_w = w;
    state->best_h = h;
    if (!GetWindowTextW(hwnd, state->title, 255)) state->title[0] = 0;
  }
  return TRUE;
}

static void print_title(const wchar_t *title) {
  char utf8[768];
  int i;
  int n = WideCharToMultiByte(CP_UTF8, 0, title, -1, utf8, (int)sizeof(utf8), NULL, NULL);
  if (n <= 0) utf8[0] = 0;
  for (i = 0; utf8[i]; i++) if (utf8[i] == '\r' || utf8[i] == '\n') utf8[i] = ' ';
  fputs(utf8, stdout);
}

static void cmd_find(const char *id, DWORD pid, const wchar_t *exe) {
  FindState state;
  DWORD found_pid = 0;
  memset(&state, 0, sizeof(state));
  state.pid = pid;
  state.exe = exe;
  EnumWindows(enum_proc, (LPARAM)&state);
  if (!state.best) {
    printf("%s OK 0\n", id);
    return;
  }
  GetWindowThreadProcessId(state.best, &found_pid);
  printf("%s OK %llu %d %d %d %lu %d ", id, (unsigned long long)(UINT_PTR)state.best, state.best_visible, state.best_w, state.best_h, (unsigned long)found_pid, state.best_main);
  print_title(state.title);
  fputs("\n", stdout);
}

static void cmd_ensure(const char *id, HWND hwnd, HWND parent, int x, int y, int w, int h, int visible) {
  RECT rect;
  POINT origin;
  int fixed = 0;
  if (!IsWindow(hwnd)) {
    printf("%s ERR gone\n", id);
    return;
  }
  if (GetParent(hwnd) != parent) {
    fixed |= 1;
    embed_window(hwnd, parent, x, y, w, h, visible);
  }
  if (IsZoomed(hwnd) || IsIconic(hwnd)) {
    fixed |= 2;
    ShowWindow(hwnd, SW_RESTORE);
  }
  if (!style_is_embedded(hwnd)) {
    fixed |= 4;
    apply_child_style(hwnd);
    place(hwnd, x, y, w, h, visible, SWP_FRAMECHANGED);
  }
  if (GetWindowRect(hwnd, &rect)) {
    origin.x = rect.left;
    origin.y = rect.top;
    ScreenToClient(parent, &origin);
    if (origin.x != x || origin.y != y || rect.right - rect.left != w || rect.bottom - rect.top != h) {
      fixed |= 8;
      place(hwnd, x, y, w, h, visible, 0);
    }
  }
  if ((IsWindowVisible(hwnd) ? 1 : 0) != (visible ? 1 : 0)) {
    fixed |= 16;
    ShowWindow(hwnd, visible ? SW_SHOWNA : SW_HIDE);
  }
  if (visible && GetWindow(parent, GW_CHILD) != hwnd) {
    fixed |= 32;
    SetWindowPos(hwnd, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER);
  }
  printf("%s OK %d\n", id, fixed);
}

/* 跨进程 SetParent 后子窗口不会收到 WM_ACTIVATE，Chromium 认为窗口未激活，
 * 于是忽略键盘输入与输入法。这里临时共享输入队列，把父窗口置前并给子窗口
 * 补发激活/焦点消息，最后把焦点真正放到子窗口上。 */
static DWORD window_thread(HWND hwnd) { return hwnd ? GetWindowThreadProcessId(hwnd, NULL) : 0; }

static void cmd_focus(const char *id, HWND hwnd, HWND parent) {
  DWORD self, pThread, cThread;
  int attachedP = 0, attachedC = 0, focused = 0;
  if (!IsWindow(hwnd)) { printf("%s ERR gone\n", id); return; }
  if (!IsWindow(parent)) parent = GetParent(hwnd);
  self = GetCurrentThreadId();
  pThread = window_thread(parent);
  cThread = window_thread(hwnd);
  if (pThread && pThread != self) attachedP = AttachThreadInput(self, pThread, TRUE);
  if (cThread && cThread != self && cThread != pThread) attachedC = AttachThreadInput(self, cThread, TRUE);
  /* 已经处于激活状态时直接返回，避免周期校正反复抢焦点。 */
  if (GetFocus() == hwnd) {
    if (attachedC) AttachThreadInput(self, cThread, FALSE);
    if (attachedP) AttachThreadInput(self, pThread, FALSE);
    printf("%s OK 1\n", id);
    return;
  }
  if (IsWindow(parent)) {
    ShowWindow(parent, SW_SHOW);
    SetForegroundWindow(parent);
    SetActiveWindow(parent);
    SendMessageW(parent, WM_ACTIVATEAPP, TRUE, 0);
    SendMessageW(parent, WM_ACTIVATE, MAKEWPARAM(WA_ACTIVE, 0), 0);
  }
  ShowWindow(hwnd, SW_SHOW);
  SendMessageW(hwnd, WM_ACTIVATEAPP, TRUE, 0);
  SendMessageW(hwnd, WM_ACTIVATE, MAKEWPARAM(WA_ACTIVE, 0), (LPARAM)parent);
  SendMessageW(hwnd, WM_SETFOCUS, (WPARAM)parent, 0);
  SetFocus(hwnd);
  focused = (GetFocus() == hwnd) ? 1 : 0;
  if (attachedC) AttachThreadInput(self, cThread, FALSE);
  if (attachedP) AttachThreadInput(self, pThread, FALSE);
  printf("%s OK %d\n", id, focused);
}

static void cmd_release(const char *id, HWND hwnd) {
  SavedStyle *saved;
  if (!IsWindow(hwnd)) {
    printf("%s OK gone\n", id);
    return;
  }
  ShowWindow(hwnd, SW_HIDE);
  SetParent(hwnd, NULL);
  saved = find_saved(hwnd);
  if (saved) {
    SetWindowLongPtrW(hwnd, GWL_STYLE, saved->style & ~WS_CHILD);
    SetWindowLongPtrW(hwnd, GWL_EXSTYLE, saved->exstyle);
    saved->hwnd = NULL;
  } else {
    LONG_PTR style = GetWindowLongPtrW(hwnd, GWL_STYLE);
    SetWindowLongPtrW(hwnd, GWL_STYLE, (style & ~WS_CHILD) | WS_OVERLAPPEDWINDOW);
  }
  SetWindowPos(hwnd, NULL, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
  printf("%s OK released\n", id);
}

int main(void) {
  char line[1024];
  enable_dpi_awareness();
  setvbuf(stdout, NULL, _IONBF, 0);
  printf("0 READY\n");
  while (fgets(line, sizeof(line), stdin)) {
    char id[32] = {0}, cmd[32] = {0}, a[64] = {0}, b[64] = {0};
    int x = 0, y = 0, w = 0, h = 0, visible = 1;
    int n = sscanf(line, "%31s %31s %63s %63s %d %d %d %d %d", id, cmd, a, b, &x, &y, &w, &h, &visible);
    if (n < 2) continue;
    if (strcmp(cmd, "ping") == 0) {
      printf("%s OK pong\n", id);
    } else if (strcmp(cmd, "find") == 0 && n >= 3) {
      cmd_find(id, (DWORD)strtoul(a, NULL, 10), NULL);
    } else if (strcmp(cmd, "findexe") == 0 && n >= 3) {
      wchar_t exe[64];
      MultiByteToWideChar(CP_UTF8, 0, a, -1, exe, 64);
      cmd_find(id, 0, exe);
    } else if (strcmp(cmd, "embed") == 0 && n >= 8) {
      int ok = embed_window(parse_hwnd(a), parse_hwnd(b), x, y, w, h, n >= 9 ? visible : 1);
      if (ok) printf("%s OK embedded\n", id); else printf("%s ERR embed-failed %lu\n", id, (unsigned long)GetLastError());
    } else if (strcmp(cmd, "ensure") == 0 && n >= 8) {
      cmd_ensure(id, parse_hwnd(a), parse_hwnd(b), x, y, w, h, n >= 9 ? visible : 1);
    } else if (strcmp(cmd, "move") == 0 && n >= 3) {
      /* move <hwnd> <x> <y> <w> <h>: 第二个参数位置被 sscanf 读为字符串 b。 */
      int mx = 0, my = 0, mw = 0, mh = 0;
      if (sscanf(line, "%*s %*s %*s %d %d %d %d", &mx, &my, &mw, &mh) == 4 && IsWindow(parse_hwnd(a))) {
        place(parse_hwnd(a), mx, my, mw, mh, IsWindowVisible(parse_hwnd(a)), 0);
        printf("%s OK moved\n", id);
      } else printf("%s ERR move\n", id);
    } else if (strcmp(cmd, "show") == 0 && n >= 4) {
      HWND hwnd = parse_hwnd(a);
      if (IsWindow(hwnd)) { ShowWindow(hwnd, atoi(b) ? SW_SHOWNA : SW_HIDE); printf("%s OK shown\n", id); }
      else printf("%s ERR gone\n", id);
    } else if (strcmp(cmd, "focus") == 0 && n >= 4) {
      cmd_focus(id, parse_hwnd(a), parse_hwnd(b));
    } else if (strcmp(cmd, "release") == 0 && n >= 3) {
      cmd_release(id, parse_hwnd(a));
    } else if (strcmp(cmd, "close") == 0 && n >= 3) {
      HWND hwnd = parse_hwnd(a);
      if (IsWindow(hwnd)) { PostMessageW(hwnd, WM_CLOSE, 0, 0); printf("%s OK closing\n", id); }
      else printf("%s OK gone\n", id);
    } else if (strcmp(cmd, "alive") == 0 && n >= 3) {
      printf("%s OK %d\n", id, IsWindow(parse_hwnd(a)) ? 1 : 0);
    } else if (strcmp(cmd, "pid") == 0 && n >= 3) {
      /* 返回窗口所属进程，供宿主校验句柄是否仍然指向官方客户端，而不是自己。 */
      HWND hwnd = parse_hwnd(a);
      DWORD owner = 0;
      if (IsWindow(hwnd)) GetWindowThreadProcessId(hwnd, &owner);
      printf("%s OK %lu\n", id, (unsigned long)owner);
    } else if (strcmp(cmd, "quit") == 0) {
      printf("%s OK bye\n", id);
      break;
    } else {
      printf("%s ERR unknown\n", id);
    }
  }
  return 0;
}
