; Spot On installer (Inno Setup 6). Build it with build-installer.ps1, which fills the stage
; folder and passes the version number. Installs for the current Windows user only (no
; administrator prompt) into a folder the app can write its settings to.

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#define AppName "Spot On"
#define Launcher "start-dxspots.vbs"

[Setup]
AppId={{6B1C0C0E-5D0B-4C6E-9B55-2F3D8E1A7A41}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher=Spot On
DefaultDirName={localappdata}\Programs\{#AppName}
DefaultGroupName={#AppName}
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=Output
OutputBaseFilename=SpotOn-Setup-{#AppVersion}
SetupIconFile=spoton.ico
UninstallDisplayIcon={app}\spoton.ico
UninstallDisplayName={#AppName}
WizardStyle=modern
Compression=lzma2
SolidCompression=yes
CloseApplications=no

[Tasks]
Name: "desktopicon"; Description: "Put a Spot On icon on the desktop"

[Files]
Source: "stage\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\{#AppName}"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\{#Launcher}"""; WorkingDir: "{app}"; IconFilename: "{app}\spoton.ico"; Comment: "Start Spot On"
Name: "{group}\Uninstall {#AppName}"; Filename: "{uninstallexe}"
Name: "{userdesktop}\{#AppName}"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\{#Launcher}"""; WorkingDir: "{app}"; IconFilename: "{app}\spoton.ico"; Comment: "Start Spot On"; Tasks: desktopicon

[Run]
Filename: "{sys}\wscript.exe"; Parameters: """{app}\{#Launcher}"""; WorkingDir: "{app}"; Description: "Start Spot On now"; Flags: postinstall nowait skipifsilent

[UninstallRun]
; Stop a running Spot On first, so its files can be removed
Filename: "{sys}\wscript.exe"; Parameters: """{app}\{#Launcher}"" /stop"; WorkingDir: "{app}"; Flags: runhidden; RunOnceId: "StopSpotOn"

[UninstallDelete]
Type: files; Name: "{app}\spoton.log"
Type: files; Name: "{app}\spoton.previous.log"
Type: files; Name: "{app}\setup-answers.json"

[Code]
const
  // Files the app itself writes in its folder; they are the user's settings
  SettingsFileName = 'settings.json';
  AnswersFileName  = 'setup-answers.json';

var
  StationPage: TInputQueryWizardPage;
  QrzPage: TInputQueryWizardPage;
  HrdPage: TWizardPage;
  HrdCheck: TNewCheckBox;
  HrdEdit: TNewEdit;
  HrdBrowse: TNewButton;

{ An earlier install with saved settings: keep them and do not ask the questions again }
function IsUpgrade(): Boolean;
begin
  Result := FileExists(AddBackslash(WizardDirValue) + SettingsFileName);
end;

function DefaultHrdLog(): String;
begin
  Result := ExpandConstant('{userappdata}\HRDLLC\HRD Logbook\HRD My Logbook.mdb');
end;

function IsLetter(C: Char): Boolean;
begin
  Result := (C >= 'A') and (C <= 'Z');
end;

function IsDigit(C: Char): Boolean;
begin
  Result := (C >= '0') and (C <= '9');
end;

{ A callsign: 3 to 10 letters and digits (a / is allowed), with at least one of each }
function LooksLikeCallsign(S: String): Boolean;
var
  I: Integer;
  Letters, Digits: Boolean;
begin
  Result := False;
  Letters := False;
  Digits := False;
  if (Length(S) < 3) or (Length(S) > 10) then Exit;
  for I := 1 to Length(S) do
  begin
    if IsLetter(S[I]) then Letters := True
    else if IsDigit(S[I]) then Digits := True
    else if S[I] <> '/' then Exit;
  end;
  Result := Letters and Digits and (S[1] <> '/');
end;

{ A grid square: FN31 or FN31pr }
function LooksLikeGrid(S: String): Boolean;
begin
  Result := False;
  if (Length(S) <> 4) and (Length(S) <> 6) then Exit;
  if not (IsLetter(S[1]) and (S[1] <= 'R') and IsLetter(S[2]) and (S[2] <= 'R')) then Exit;
  if not (IsDigit(S[3]) and IsDigit(S[4])) then Exit;
  if Length(S) = 6 then
    if not (IsLetter(S[5]) and (S[5] <= 'X') and IsLetter(S[6]) and (S[6] <= 'X')) then Exit;
  Result := True;
end;

{ Text as a JSON string, plain ASCII only (anything else is written as \uXXXX) }
function JsonText(S: String): String;
var
  I, C: Integer;
begin
  Result := '"';
  for I := 1 to Length(S) do
  begin
    C := Ord(S[I]);
    if (C = 34) or (C = 92) then Result := Result + '\' + S[I]
    else if (C < 32) or (C > 126) then Result := Result + '\u' + Format('%.4x', [C])
    else Result := Result + S[I];
  end;
  Result := Result + '"';
end;

procedure HrdCheckClick(Sender: TObject);
begin
  HrdEdit.Enabled := HrdCheck.Checked;
  HrdBrowse.Enabled := HrdCheck.Checked;
end;

procedure HrdBrowseClick(Sender: TObject);
var
  FileName: String;
begin
  FileName := HrdEdit.Text;
  if GetOpenFileName('Choose your HRD logbook file', FileName, ExtractFilePath(HrdEdit.Text),
     'HRD logbook (*.mdb;*.accdb)|*.mdb;*.accdb|All files (*.*)|*.*', 'mdb') then
    HrdEdit.Text := FileName;
end;

procedure InitializeWizard();
var
  Note: TNewStaticText;
  Value: String;
begin
  { Page 1: the station }
  StationPage := CreateInputQueryPage(wpSelectTasks, 'Your station',
    'Spot On needs your callsign.',
    'Your callsign is used to log in to the DX cluster and to show how far away stations are.' + #13#10 +
    'You can change all of this later in Spot On under Configure.');
  StationPage.Add('Your callsign (for example W1AW):', False);
  StationPage.Add('Your grid square (for example FN31pr). Leave empty if you do not know it:', False);
  StationPage.Values[0] := ExpandConstant('{param:CALLSIGN|}');
  StationPage.Values[1] := ExpandConstant('{param:GRID|}');

  { Page 2: QRZ }
  QrzPage := CreateInputQueryPage(StationPage.ID, 'QRZ.com login (optional)',
    'Spot On can look up callsigns on QRZ.com.',
    'Type the user name and password you use on QRZ.com. They are kept on this PC only and are' + #13#10 +
    'sent only to QRZ.com. Full lookups need a QRZ XML subscription.' + #13#10 + #13#10 +
    'No QRZ.com account? Leave both boxes empty and press Next.');
  QrzPage.Add('QRZ.com user name (usually your callsign):', False);
  QrzPage.Add('QRZ.com password:', True);
  QrzPage.Values[0] := ExpandConstant('{param:QRZUSER|}');
  QrzPage.Values[1] := ExpandConstant('{param:QRZPASS|}');

  { Page 3: the HRD logbook }
  HrdPage := CreateCustomPage(QrzPage.ID, 'Ham Radio Deluxe logbook',
    'Spot On can tell you when you have already worked a station.');

  Note := TNewStaticText.Create(HrdPage);
  Note.Parent := HrdPage.Surface;
  Note.Left := 0;
  Note.Top := 0;
  Note.Width := HrdPage.SurfaceWidth;
  Note.AutoSize := False;
  Note.WordWrap := True;
  Note.Height := ScaleY(48);
  Note.Caption := 'Spot On only reads your Ham Radio Deluxe logbook; it never changes it. ' +
    'The box below already shows the usual place for the logbook. Press Browse only if yours is somewhere else.';

  HrdCheck := TNewCheckBox.Create(HrdPage);
  HrdCheck.Parent := HrdPage.Surface;
  HrdCheck.Left := 0;
  HrdCheck.Top := Note.Top + Note.Height + ScaleY(8);
  HrdCheck.Width := HrdPage.SurfaceWidth;
  HrdCheck.Caption := 'Check my HRD logbook for stations I have already worked';
  HrdCheck.OnClick := @HrdCheckClick;

  HrdEdit := TNewEdit.Create(HrdPage);
  HrdEdit.Parent := HrdPage.Surface;
  HrdEdit.Left := 0;
  HrdEdit.Top := HrdCheck.Top + HrdCheck.Height + ScaleY(12);
  HrdEdit.Width := HrdPage.SurfaceWidth - ScaleX(90);

  HrdBrowse := TNewButton.Create(HrdPage);
  HrdBrowse.Parent := HrdPage.Surface;
  HrdBrowse.Left := HrdEdit.Width + ScaleX(8);
  HrdBrowse.Top := HrdEdit.Top - ScaleY(1);
  HrdBrowse.Width := ScaleX(82);
  HrdBrowse.Height := HrdEdit.Height + ScaleY(2);
  HrdBrowse.Caption := 'Browse...';
  HrdBrowse.OnClick := @HrdBrowseClick;

  Value := ExpandConstant('{param:HRDPATH|}');
  if Value = '' then Value := DefaultHrdLog();
  HrdEdit.Text := Value;
  { Ticked when a logbook is there (or one was named on the command line) }
  HrdCheck.Checked := FileExists(Value) and (ExpandConstant('{param:NOHRD|}') = '');
  HrdCheckClick(nil);
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := False;
  if (PageID = StationPage.ID) or (PageID = QrzPage.ID) or (PageID = HrdPage.ID) then
    Result := IsUpgrade();
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  Call, Grid, User, Pass: String;
begin
  Result := True;
  if CurPageID = StationPage.ID then
  begin
    Call := Uppercase(Trim(StationPage.Values[0]));
    Grid := Uppercase(Trim(StationPage.Values[1]));
    StationPage.Values[0] := Call;
    if not LooksLikeCallsign(Call) then
    begin
      MsgBox('Please type your callsign, for example W1AW.', mbInformation, MB_OK);
      Result := False;
    end
    else if (Grid <> '') and not LooksLikeGrid(Grid) then
    begin
      MsgBox('That does not look like a grid square. A grid square looks like FN31 or FN31pr.' + #13#10 +
             'If you do not know yours, leave the box empty.', mbInformation, MB_OK);
      Result := False;
    end;
  end
  else if CurPageID = QrzPage.ID then
  begin
    User := Trim(QrzPage.Values[0]);
    Pass := Trim(QrzPage.Values[1]);
    if (User = '') <> (Pass = '') then
    begin
      MsgBox('Please type both the QRZ.com user name and the password, or leave both boxes empty.', mbInformation, MB_OK);
      Result := False;
    end;
  end
  else if CurPageID = HrdPage.ID then
  begin
    if HrdCheck.Checked and not FileExists(Trim(HrdEdit.Text)) then
    begin
      MsgBox('The HRD logbook was not found at:' + #13#10 + Trim(HrdEdit.Text) + #13#10 + #13#10 +
             'Press Browse to find it, or untick the box to go on without it.' + #13#10 +
             'You can set it later in Spot On under Configure.', mbInformation, MB_OK);
      Result := False;
    end;
  end;
end;

{ Stop a Spot On that is running from an earlier install, so its files can be replaced }
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  OldLauncher: String;
  ResultCode: Integer;
begin
  Result := '';
  OldLauncher := AddBackslash(WizardDirValue) + '{#Launcher}';
  if FileExists(OldLauncher) then
  begin
    Exec(ExpandConstant('{sys}\wscript.exe'), '"' + OldLauncher + '" /stop', WizardDirValue, SW_HIDE, ewWaitUntilTerminated, ResultCode);
    Sleep(1500);
  end;
end;

{ Hand the answers to the app: it applies them the first time it starts, then deletes the file }
procedure WriteAnswers();
var
  Json: String;
  HrdOn: String;
begin
  if HrdCheck.Checked then HrdOn := 'true' else HrdOn := 'false';
  Json := '{' + #13#10 +
    ' "callsign": '    + JsonText(Uppercase(Trim(StationPage.Values[0]))) + ',' + #13#10 +
    ' "homeGrid": '    + JsonText(Trim(StationPage.Values[1])) + ',' + #13#10 +
    ' "qrzUsername": ' + JsonText(Trim(QrzPage.Values[0])) + ',' + #13#10 +
    ' "qrzPassword": ' + JsonText(Trim(QrzPage.Values[1])) + ',' + #13#10 +
    ' "hrdEnabled": '  + HrdOn + ',' + #13#10 +
    ' "hrdPath": '     + JsonText(Trim(HrdEdit.Text)) + #13#10 +
    '}' + #13#10;
  if not SaveStringToFile(ExpandConstant('{app}\') + AnswersFileName, Json, False) then
    MsgBox('Your answers could not be saved. Spot On will still start; open Configure in Spot On and type them there.', mbInformation, MB_OK);
end;

var
  WasUpgrade: Boolean;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  { Decided before the files are copied; the app creates settings.json only when it first runs }
  if CurStep = ssInstall then WasUpgrade := IsUpgrade();
  if (CurStep = ssPostInstall) and not WasUpgrade then WriteAnswers();
end;

{ After the program files are gone: ask whether the settings go too (kept by default) }
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  RemoveSettings: Boolean;
begin
  if CurUninstallStep <> usPostUninstall then Exit;
  if not DirExists(ExpandConstant('{app}')) then Exit;
  if UninstallSilent then
    RemoveSettings := Pos('/REMOVESETTINGS', Uppercase(GetCmdTail)) > 0
  else
    RemoveSettings := MsgBox('Do you also want to remove your Spot On settings (callsign, QRZ login, favorites and worked lists)?' + #13#10 + #13#10 +
      'Choose No if you plan to install Spot On again and want to keep them.', mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES;
  if RemoveSettings then
    DelTree(ExpandConstant('{app}'), True, True, True);
end;
