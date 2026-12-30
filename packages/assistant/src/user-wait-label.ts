const WAIT_NAMES: Record<string, string> = {
  shell_exec: "执行命令",
  recipe_list: "查看命令配方",
  recipe_save: "登记命令配方",
  recipe_run: "运行命令配方",
  recipe_manage: "管理命令配方",
  terminal_exec: "主机命令",
  herdr_pi_control: "向 Pi 发送",
  computer_action: "操作应用",
  write_file: "写入文件",
  edit_file: "修改文件",
  read_file: "读取文件",
  list_directory: "列出目录",
  search_files: "搜索文件",
  task_read: "查看提醒",
};

const TASK_WRITE_WAIT_NAMES: Record<string, string> = {
  create: "创建提醒",
  reschedule: "调整提醒",
  cancel: "取消提醒",
  ack: "确认提醒结果",
  repeat_create: "重复提醒",
  repeat_cancel: "取消重复提醒",
  repeat_pause: "暂停重复提醒",
  repeat_resume: "恢复重复提醒",
};

function toolAction(input: unknown): string | undefined {
  return typeof input === "object" && input !== null && typeof (input as { action?: unknown }).action === "string"
    ? (input as { action: string }).action
    : undefined;
}

/** Desktop and Telegram copy while a Run is blocked on the user. */
export function userWaitLabel(input: { herdr?: boolean; toolName?: string | undefined; toolInput?: unknown }): string | null {
  if (input.herdr) return "在等你：选 Pi 目标";
  if (!input.toolName) return null;
  if (input.toolName === "task_write") {
    const action = toolAction(input.toolInput);
    return `等你确认：${(action && TASK_WRITE_WAIT_NAMES[action]) || "这次操作"}`;
  }
  return `等你确认：${WAIT_NAMES[input.toolName] ?? "这次操作"}`;
}
