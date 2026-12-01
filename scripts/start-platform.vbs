' 隐藏窗口启动 mbai-platform（任务计划程序在登录时调用）
'
' 为什么用 VBS：任务计划程序的交互式任务会弹控制台窗口，而 pythonw.exe 会让
' uvicorn 的 stdout 变成 None 从而丢日志。这里用 wscript 的 Run(..., 0, False)
' 把 cmd 窗口完全隐藏，同时把 stdout/stderr 落到 data\logs\platform.out。
'
' 修改仓库位置时只改 root 一行。

Option Explicit
Dim q, sh, root, py, logdir, out, cmd

q = Chr(34)
Set sh = CreateObject("WScript.Shell")

root = "D:\AI\mbai-platform"
py = root & "\.venv\Scripts\python.exe"
logdir = root & "\data\logs"
out = logdir & "\platform.out"

' 日志目录必须提前存在：输出重定向发生在 Python 启动之前
sh.Run "cmd /c if not exist " & q & logdir & q & " mkdir " & q & logdir & q, 0, True

sh.CurrentDirectory = root
' 让 Python 的 stdout/stderr 统一 UTF-8：默认会跟随系统 ANSI(cp936)，
' 日志里中文变成 GBK，跨工具（编辑器 / Agent / Get-Content）读起来容易乱码
sh.Environment("PROCESS")("PYTHONIOENCODING") = "utf-8"
' 每次启动覆盖日志，避免无限增长；需要保留历史就在变化前自己拷走
cmd = "cmd /c " & q & q & py & q & " -m platform_core.cli serve --host 0.0.0.0 --port 8010 > " & q & out & q & " 2>&1" & q
sh.Run cmd, 0, False
