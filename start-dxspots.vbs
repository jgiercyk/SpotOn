' Spot On launcher: starts the server with no console window, then opens the dashboard.
' Works from wherever this folder lives; nothing here is tied to one user or path.
' Everything the server prints goes to spoton.log next to this file (the one from the
' launch before is kept as spoton.previous.log).
Option Explicit

Const DEFAULT_PORT      = "3000"  ' same default as server.js; set SPOTON_PORT to change both
Const PORT_FREE_WAIT_MS = 500     ' pause between checks that the old server's port is free
Const PORT_FREE_TRIES   = 8       ' how many checks before the port counts as taken by another program
Const SERVER_POLL_MS    = 500     ' pause between checks that the new server answers
Const SERVER_WAIT_MS    = 30000   ' longest wait for the new server (a slow or cold PC needs this)
Const LOG_NAME          = "spoton.log"
Const LOG_PREVIOUS_NAME = "spoton.previous.log"
Const BUNDLED_NODE      = "node\node.exe"   ' used first when the folder you were given contains it
Const CHECK_PATH        = "/api/qrz/status" ' answered only by Spot On: JSON containing "enabled"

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

Sub Fail(text)
  Tell text
  WScript.Quit 1
End Sub

' True when something is listening on our port.
Function PortInUse()
  Dim check
  check = "powershell -NoProfile -NonInteractive -Command " & _
    """if (Get-NetTCPConnection -LocalPort " & port & " -State Listen -ErrorAction SilentlyContinue) { exit 3 } else { exit 0 }"""
  PortInUse = (shell.Run(check, 0, True) = 3)
End Function

' True when Spot On itself answers on the port (other web servers do not know this address).
Function SpotOnAnswers()
  Dim http
  SpotOnAnswers = False
  On Error Resume Next
  Set http = CreateObject("WinHttp.WinHttpRequest.5.1")
  http.SetProxy 1                       ' direct: never through a proxy for this PC
  http.SetTimeouts 2000, 2000, 2000, 2000
  http.Open "GET", "http://" & host & ":" & port & CHECK_PATH, False
  http.Send
  If Err.Number = 0 Then
    If http.Status = 200 Then
      If InStr(http.ResponseText, """enabled""") > 0 Then SpotOnAnswers = True
    End If
  End If
  ' Any error here only means "not answering yet"; the caller keeps waiting until its time is up.
  On Error GoTo 0
End Function

port = shell.ExpandEnvironmentStrings("%SPOTON_PORT%")
If port = "%SPOTON_PORT%" Or Not IsNumeric(port) Then port = DEFAULT_PORT

host = shell.ExpandEnvironmentStrings("%SPOTON_HOST%")
If host = "%SPOTON_HOST%" Or host = "" Or host = "0.0.0.0" Then host = "127.0.0.1"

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

' Stop a Spot On server left running from last time. Only the Node process that is listening
' on our port is stopped - other Node programs on this PC are left alone.
Dim stopOldServer, tries
stopOldServer = "powershell -NoProfile -NonInteractive -Command " & _
  """Get-NetTCPConnection -LocalPort " & port & " -State Listen -ErrorAction SilentlyContinue | " & _
  "ForEach-Object { Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue } | " & _
  "Where-Object { $_.ProcessName -eq 'node' } | Stop-Process -Force"""
shell.Run stopOldServer, 0, True

' Wait for the port to be free; if it never is, another program (not Node) is using it.
tries = 0
Do While PortInUse()
  tries = tries + 1
  If tries >= PORT_FREE_TRIES Then
    Fail "Spot On cannot start because another program on this PC is already using port " & port & "." & vbCrLf & vbCrLf & _
         "Restart the PC and double-click start-dxspots again. If this keeps" & vbCrLf & _
         "happening, tell the person who gave you Spot On."
  End If
  WScript.Sleep PORT_FREE_WAIT_MS
Loop

' Keep the last log, start a new one.
On Error Resume Next
If fso.FileExists(folder & "\" & LOG_PREVIOUS_NAME) Then fso.DeleteFile folder & "\" & LOG_PREVIOUS_NAME, True
If fso.FileExists(folder & "\" & LOG_NAME) Then fso.MoveFile folder & "\" & LOG_NAME, folder & "\" & LOG_PREVIOUS_NAME
' A log that cannot be moved is simply overwritten below; starting Spot On matters more.
On Error GoTo 0

' Start the server (hidden window), everything it prints goes to the log
shell.Run "cmd /c """ & nodeCmd & " server.js > """ & LOG_NAME & """ 2>&1""", 0, False

' Wait until Spot On really answers, then open the dashboard
Dim startedAt
startedAt = Now
Do While Not SpotOnAnswers()
  ' Real elapsed time: a refused connection can itself take a couple of seconds.
  If DateDiff("s", startedAt, Now) * 1000 >= SERVER_WAIT_MS Then
    Fail "Spot On did not start within " & (SERVER_WAIT_MS \ 1000) & " seconds." & vbCrLf & vbCrLf & _
         "Please try double-clicking start-dxspots again." & vbCrLf & _
         "If it still does not start, send the file " & LOG_NAME & " (in the Spot On folder)" & vbCrLf & _
         "to the person who gave you Spot On."
  End If
  WScript.Sleep SERVER_POLL_MS
Loop

' Open the dashboard in the default browser
shell.Run "http://localhost:" & port, 1, False
