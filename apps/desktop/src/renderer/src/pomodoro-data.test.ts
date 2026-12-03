import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PomodoroPanel } from "./pomodoro.js";
import { validPomodoroMinutes } from "./pomodoro-data.js";

test("pomodoro accepts only whole minute durations within the backend range", () => {
  for (const value of ["1", "25", "180"]) assert.equal(validPomodoroMinutes(value), true);
  for (const value of ["", "0", "181", "1.5", "-1", "1e2", "25 status"]) assert.equal(validPomodoroMinutes(value), false);
  const html = renderToStaticMarkup(createElement(PomodoroPanel, { enabled: true, busy: true, output: "" }));
  assert.doesNotMatch(html, /助手正在处理消息|id="focus-minutes"[^>]*disabled/);
});
