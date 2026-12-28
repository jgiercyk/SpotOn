' Spot On launcher: starts the server with no console window, then opens the dashboard.
' Works from wherever this folder lives; nothing here is tied to one user or path.
' Everything the server prints goes to spoton.log next to this file (the one from the
' launch before is kept as spoton.previous.log).
Option Explicit

Const DEFAULT_PORT      = "3000"  ' same default as server.js; set SPOTON_PORT to change both
Const PORT_FREE_POLL_MS = 200     ' pause between checks that the old server's port is free
Const PORT_FREE_MAX_MS  = 4000    ' longest wait for a stopped old Spot On to let go of the port
Const SERVER_POLL_MS    = 500     ' pause between checks that the new server answers
Const SERVER_WAIT_MS    = 30000   ' longest wait for the new server (a slow or cold PC needs this)
Const LOG_NAME          = "spoton.log"
Const LOG_PREVIOUS_NAME = "spoton.previous.log"
Const BUNDLED_NODE      = "node\node.exe"   ' used first when the folder you were given contains it
Const PING_PATH         = "/api/ping"       ' Spot On answers {"app":"spot-on","pid":N}
Const PING_APP_TEXT     = """app"":""spot-on"""
Const CHECK_PATH        = "/api/qrz/status" ' older Spot On (no /api/ping): JSON containing "enabled"
Const STOPPED_MARK      = "[launcher] Spot On has stopped."  ' written to the log when the server program ends
Const PORT_TAKEN_EXIT   = 3       ' exit code of the port check: another program holds the port

Dim shell, fso, port, host, nodeCmd, folder

Set shell = CreateObject("WScript.Shell")
Set fso   = CreateObject("Scripting.FileSystemObject")
folder = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = folder

' All messages to the user go through here. A person sees a message box; when SPOTON_TEST is
' set (testing only) the text is printed instead so nothing waits for a click.
Sub Tell(text)
  If shell.ExpandEnvironmentStrings("%SPOTON_TEST%") <> "%SPOTON_TEST%" Then
    WScript.Echo text
  Else
    MsgBox text, vbOKOnly + vbInformation, "Spot On"
  End If
End Sub

' "start-dxspots.vbs /stop" (used by the installer and the uninstaller) only stops a running
' Spot On and never shows a message.
Dim stopOnly
stopOnly = False
If WScript.Arguments.Count > 0 Then stopOnly = (LCase(WScript.Arguments(0)) = "/stop")

Sub Fail(text)
  If stopOnly Then WScript.Quit 0
  Tell text
  WScript.Quit 1
End Sub

' True when the server program has already ended: the command that started it writes STOPPED_MARK
' at the end of the log when it ends. While it runs the log is open for writing and cannot be read.
Function ServerStopped()
  Dim f, text
  ServerStopped = False
  On Error Resume Next
  Set f = fso.OpenTextFile(folder & "\" & LOG_NAME, 1)
  If Err.Number = 0 Then
    text = f.ReadAll
    f.Close
    If Err.Number = 0 Then ServerStopped = (InStr(text, STOPPED_MARK & " " & launchId) > 0)
  End If
  ' A log that cannot be read yet only means "still running"; the caller keeps waiting until its time is up.
  On Error GoTo 0
End Function

' The text a GET of `path` on our port answers with status 200, or "" (no answer, or an error).
Function AnswerOf(path)
  Dim http
  AnswerOf = ""
  On Error Resume Next
  Set http = CreateObject("WinHttp.WinHttpRequest.5.1")
  http.SetProxy 1                       ' direct: never through a proxy for this PC
  http.SetTimeouts 2000, 2000, 2000, 2000
  http.Open "GET", "http://" & host & ":" & port & path, False
  http.Send
  If Err.Number = 0 Then
    If http.Status = 200 Then AnswerOf = http.ResponseText
  End If
  ' Any error here only means "not answering (yet)"; the callers decide what that means.
  On Error GoTo 0
End Function

' True when Spot On itself answers on the port (other web servers do not know these addresses).
Function SpotOnAnswers()
  SpotOnAnswers = (InStr(AnswerOf(PING_PATH), PING_APP_TEXT) > 0)
End Function

' Process number of the Spot On server answering on the port: from /api/ping, or "node" for an
' older Spot On that only answers CHECK_PATH; "" when nothing there answers as Spot On.
Function OldSpotOn()
  Dim text, re, m
  OldSpotOn = ""
  text = AnswerOf(PING_PATH)
  If InStr(text, PING_APP_TEXT) > 0 Then
    Set re = New RegExp
    re.Pattern = """pid"":(\d+)"
    Set m = re.Execute(text)
    If m.Count > 0 Then OldSpotOn = m(0).SubMatches(0)
  ElseIf InStr(AnswerOf(CHECK_PATH), """enabled""") > 0 Then
    OldSpotOn = "node"
  End If
End Function

port = shell.ExpandEnvironmentStrings("%SPOTON_PORT%")
If port = "%SPOTON_PORT%" Or Not IsNumeric(port) Then port = DEFAULT_PORT

' host: the address the server listens on, used for the checks and for the page the browser opens.
' "All addresses" (SPOTON_HOST=0.0.0.0 or ::) and no setting both mean this PC.
Dim pageHost
host = shell.ExpandEnvironmentStrings("%SPOTON_HOST%")
If host = "%SPOTON_HOST%" Or host = "" Or host = "0.0.0.0" Or host = "::" Then host = "127.0.0.1"
If InStr(host, ":") > 0 And Left(host, 1) <> "[" Then host = "[" & host & "]"   ' an IPv6 address in a web address
If host = "127.0.0.1" Or LCase(host) = "localhost" Then pageHost = "localhost" Else pageHost = host

' Is Node.js there? Use the copy in the node folder if there is one, else the one installed on this PC.
If fso.FileExists(folder & "\" & BUNDLED_NODE) Then
  nodeCmd = """" & BUNDLED_NODE & """"
ElseIf shell.Run("cmd /c where node >nul 2>nul", 0, True) = 0 Then
  nodeCmd = "node"
Else
  Fail "Spot On needs a free program called Node.js, and it is not installed on this PC." & vbCrLf & vbCrLf & _
       "1. Go to nodejs.org" & vbCrLf & _
       "2. Click the LTS download button and run the installer (keep the default choices)." & vbCrLf & _
       "3. Restart the PC, then double-click start-dxspots again." & vbCrLf & vbCrLf & _
       "More help is in README.txt."
End If

' Are the helper files there?
If Not fso.FolderExists(folder & "\node_modules\express") Or Not fso.FolderExists(folder & "\node_modules\ws") Then
  Fail "Spot On cannot start because its node_modules folder is missing or incomplete." & vbCrLf & vbCrLf & _
       "Please ask the person who gave you Spot On for the complete folder," & vbCrLf & _
       "or follow the 'node_modules' step in README.txt."
End If

' Stop a Spot On server left running from last time, then make sure the port is free - all in one
' PowerShell run, so it takes about a second. Only a server that answers as Spot On is stopped: the
' process number it gives in /api/ping (an older Spot On without /api/ping: the Node process
' listening on our port). Any other program holding the port - Node or not - is left alone and
' reported at once (waiting would not help); a stopped old Spot On gets PORT_FREE_MAX_MS to let go.
Dim oldServer, stopOld, giveUp, freePort
oldServer = OldSpotOn()
giveUp = "(Get-Date) -gt $until"          ' an old Spot On was stopped: wait for it to let go of the port
If oldServer = "" Then
  stopOld = ""
  giveUp  = "$true"                       ' nothing of ours to stop: a held port stays held
ElseIf oldServer = "node" Then
  stopOld = "Get-NetTCPConnection -LocalPort " & port & " -State Listen -ErrorAction SilentlyContinue | " & _
            "ForEach-Object { Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue } | " & _
            "Where-Object { $_.ProcessName -eq 'node' } | Stop-Process -Force; "
Else
  stopOld = "Stop-Process -Id " & oldServer & " -Force -ErrorAction SilentlyContinue; "
End If
If stopOnly Then
  If stopOld <> "" Then shell.Run "powershell -NoProfile -NonInteractive -Command """ & stopOld & """", 0, True
  WScript.Quit 0
End If
freePort = "powershell -NoProfile -NonInteractive -Command """ & stopOld & _
  "$until = (Get-Date).AddMilliseconds(" & PORT_FREE_MAX_MS & "); " & _
  "while ($true) { " & _
  "$held = @(Get-NetTCPConnection -LocalPort " & port & " -State Listen -ErrorAction SilentlyContinue); " & _
  "if ($held.Count -eq 0) { exit 0 }; " & _
  "if (" & giveUp & ") { exit " & PORT_TAKEN_EXIT & " }; " & _
  "Start-Sleep -Milliseconds " & PORT_FREE_POLL_MS & " }"""
If shell.Run(freePort, 0, True) = PORT_TAKEN_EXIT Then
  Fail "Spot On cannot start because another program on this PC is already using port " & port & "." & vbCrLf & vbCrLf & _
       "Restart the PC and double-click start-dxspots again. If this keeps" & vbCrLf & _
       "happening, tell the person who gave you Spot On."
End If

' Keep the last log, start a new one.
On Error Resume Next
If fso.FileExists(folder & "\" & LOG_PREVIOUS_NAME) Then fso.DeleteFile folder & "\" & LOG_PREVIOUS_NAME, True
If fso.FileExists(folder & "\" & LOG_NAME) Then fso.MoveFile folder & "\" & LOG_NAME, folder & "\" & LOG_PREVIOUS_NAME
If fso.FileExists(folder & "\" & LOG_NAME) Then fso.DeleteFile folder & "\" & LOG_NAME, True
' A log that cannot be moved or deleted is simply overwritten below; starting Spot On matters more.
On Error GoTo 0

' Start the server (hidden window), everything it prints goes to the log. When the server program
' ends, STOPPED_MARK and this launch's number are added to the log, so an early stop (a crash at
' startup) is seen at once. The number keeps an older server's stop from counting as this one's.
Dim launchId
Randomize
launchId = CStr(Int(Rnd * 1000000000))
' SPOTON_LAUNCHED=1 tells the server it was started from here (it then stops by itself if no browser
' ever connects to it).
shell.Run "cmd /c ""set SPOTON_LAUNCHED=1&& " & nodeCmd & " server.js > """ & LOG_NAME & """ 2>&1 & echo " & STOPPED_MARK & " " & launchId & ">> """ & LOG_NAME & """""", 0, False

' Wait until Spot On really answers, then open the dashboard
Dim startedAt
startedAt = Now
Do While Not SpotOnAnswers()
  If ServerStopped() Then
    Fail "Spot On stopped right after it started, so the dashboard cannot open." & vbCrLf & vbCrLf & _
         "Please try double-clicking start-dxspots again." & vbCrLf & _
         "If it stops again, send the file " & LOG_NAME & " (in the Spot On folder)" & vbCrLf & _
         "to the person who gave you Spot On."
  End If
  ' Real elapsed time: a refused connection can itself take a couple of seconds.
  If DateDiff("s", startedAt, Now) * 1000 >= SERVER_WAIT_MS Then
    Fail "Spot On did not start within " & (SERVER_WAIT_MS \ 1000) & " seconds." & vbCrLf & vbCrLf & _
         "Please try double-clicking start-dxspots again." & vbCrLf & _
         "If it still does not start, send the file " & LOG_NAME & " (in the Spot On folder)" & vbCrLf & _
         "to the person who gave you Spot On."
  End If
  WScript.Sleep SERVER_POLL_MS
Loop

' Open the dashboard in the default browser, at the address the server listens on (when testing,
' SPOTON_TEST set, the address is printed instead)
If shell.ExpandEnvironmentStrings("%SPOTON_TEST%") <> "%SPOTON_TEST%" Then
  Tell "Opening http://" & pageHost & ":" & port
Else
  shell.Run "http://" & pageHost & ":" & port, 1, False
End If
