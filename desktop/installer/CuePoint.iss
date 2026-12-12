; Private release qualification recipe. Public release requires the licensing gate.
#ifndef PayloadDir
  #error PayloadDir must be explicitly supplied
#endif
#ifndef ReleaseVersion
  #error ReleaseVersion must be explicitly supplied
#endif
#ifndef ArtifactDir
  #error ArtifactDir must be explicitly supplied
#endif

[Setup]
AppId={{86DB0845-D63F-46E8-854C-15FFCB95CD51}
AppName=CuePoint
AppVersion={#ReleaseVersion}
AppVerName=CuePoint {#ReleaseVersion}
VersionInfoVersion={#ReleaseVersion}.0
VersionInfoDescription=CuePoint Setup
DefaultDirName={localappdata}\Programs\CuePoint
DefaultGroupName=CuePoint
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64os
ArchitecturesInstallIn64BitMode=x64os
MinVersion=10.0.22000
OutputDir={#ArtifactDir}
OutputBaseFilename=CuePoint-{#ReleaseVersion}-win-x64-Setup
SetupIconFile={#PayloadDir}\resources\app\assets\cuepoint.ico
UninstallDisplayIcon={app}\CuePoint.exe
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
CloseApplications=no
RestartApplications=no
AlwaysRestart=no
UninstallRestartComputer=no
; Do not add InstallDelete or UninstallDelete rules for user data.

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Additional shortcuts:"; Flags: unchecked

[Files]
Source: "{#PayloadDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{userprograms}\CuePoint"; Filename: "{app}\CuePoint.exe"; WorkingDir: "{app}"
Name: "{userdesktop}\CuePoint"; Filename: "{app}\CuePoint.exe"; WorkingDir: "{app}"; Tasks: desktopicon

[Registry]
Root: HKCU; Subkey: "Software\CuePoint\Installation"; ValueType: string; ValueName: "InstallPath"; ValueData: "{app}"; Flags: uninsdeletevalue uninsdeletekeyifempty

[Code]
const
  InstallKey = 'Software\CuePoint\Installation';

var
  FLACPage: TInputOptionWizardPage;
  FLACMessage: String;

function SetProcessEnvironment(Name, Value: String): Integer;
  external 'SetEnvironmentVariableW@kernel32.dll stdcall';

procedure InitializeWizard();
begin
  FLACPage := CreateInputOptionPage(wpSelectTasks, 'Optional FLAC support',
    'Choose whether to enable FLAC playback.',
    'Setup downloads a third-party FFmpeg decoder directly from GitHub (approximately 10 MB). Internet access is required. CuePoint remains usable without FLAC support.', False, False);
  FLACPage.Add('Enable FLAC support (recommended)');
  FLACPage.Values[0] := True;
end;

function DirectoryHasEntries(const Dir: String): Boolean;
var
  Entry: TFindRec;
begin
  Result := False;
  if FindFirst(AddBackslash(Dir) + '*', Entry) then
  try
    repeat
      if (Entry.Name <> '.') and (Entry.Name <> '..') then
      begin
        Result := True;
        Break;
      end;
    until not FindNext(Entry);
  finally
    FindClose(Entry);
  end;
end;

function DestinationError(const Dir: String): String;
var
  Previous, Marker, Data: String;
begin
  Result := '';
  Marker := AddBackslash(Dir) + 'CuePoint.portable';
  Data := AddBackslash(Dir) + 'CuePoint-data';
  if FileExists(Marker) or DirExists(Marker) or FileExists(Data) or DirExists(Data) then
  begin
    Result := 'Choose another directory. Setup must not overwrite a portable CuePoint folder.';
    Exit;
  end;
  if RegQueryStringValue(HKCU, InstallKey, 'InstallPath', Previous) then
  begin
    if CompareText(AddBackslash(Previous), AddBackslash(Dir)) <> 0 then
      Result := 'CuePoint is already registered in another directory. Uninstall it before changing the installation location.';
  end
  else if DirExists(Dir) and DirectoryHasEntries(Dir) then
    Result := 'Choose an empty directory. Setup must not overwrite an unregistered application or user files.';
end;

function ApplicationIdle(const Dir: String): Boolean;
var
  Locator, Services, Processes: Variant;
  Prefix, Query: String;
begin
  Result := False;
  try
    Locator := CreateOleObject('WbemScripting.SWbemLocator');
    Services := Locator.ConnectServer('.', 'root\CIMV2');
    Processes := Services.ExecQuery('SELECT ProcessId FROM Win32_Process WHERE Name = ''CuePoint.exe''');
    if Processes.Count <> 0 then Exit;
    // Check for surviving private backend processes under this exact install directory.
    Prefix := AddBackslash(Dir);
    StringChangeEx(Prefix, '\', '\\', True);
    StringChangeEx(Prefix, '''', '\''', True);
    // WQL LIKE wildcards are avoided by checking each expected executable exactly.
    Query := 'SELECT ProcessId FROM Win32_Process WHERE ExecutablePath = ''' + Prefix + 'resources\\backend\\runtime\\node.exe'' OR ExecutablePath = ''' + Prefix + 'resources\\backend\\runtime\\audio-decoder\\ffmpeg.exe'' OR ExecutablePath = ''' + Prefix + 'resources\\backend\\runtime\\audio-decoder\\ffprobe.exe''';
    Processes := Services.ExecQuery(Query);
    Result := Processes.Count = 0;
  except
    Log('CuePoint process admission could not be verified: ' + GetExceptionMessage);
  end;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  Problem: String;
begin
  Result := True;
  if CurPageID = wpSelectDir then
  begin
    Problem := DestinationError(WizardDirValue);
    if Problem <> '' then
    begin
      MsgBox(Problem, mbError, MB_OK);
      Result := False;
    end;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := DestinationError(ExpandConstant('{app}'));
  if (Result = '') and not ApplicationIdle(ExpandConstant('{app}')) then
    Result := 'Close all CuePoint editions and allow active recording or replay operations to finish before installing. Setup will not terminate processes.';
end;

procedure FLACOutput(const S: String; const Error, FirstLine: Boolean);
begin
  Log(S);
  if (not Error) and (Trim(S) <> '') then FLACMessage := S;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  ResultCode: Integer;
  Started: Boolean;
begin
  if CurStep <> ssPostInstall then Exit;
  if WizardSilent then
  begin
    if ExpandConstant('{param:FLACSUPPORT|0}') <> '1' then Exit;
  end
  else if not FLACPage.Values[0] then Exit;
  repeat
    Started := False;
    ResultCode := -1;
    FLACMessage := '';
    try
      if not ApplicationIdle(ExpandConstant('{app}')) then
        FLACMessage := 'Close all CuePoint editions and allow active operations to finish.'
      else if (SetProcessEnvironment('NODE_OPTIONS', '') = 0) or
              (SetProcessEnvironment('NODE_PATH', '') = 0) or
              (SetProcessEnvironment('NODE_EXTRA_CA_CERTS', '') = 0) or
              (SetProcessEnvironment('NODE_TLS_REJECT_UNAUTHORIZED', '') = 0) or
              (SetProcessEnvironment('NODE_USE_ENV_PROXY', '') = 0) then
        FLACMessage := 'Could not prepare the acquisition process environment.'
      else
      begin
        if not WizardSilent then WizardForm.StatusLabel.Caption := 'Downloading and verifying optional FLAC support...';
        Started := ExecAndLogOutput(ExpandConstant('{app}\resources\backend\runtime\node.exe'),
          '"' + ExpandConstant('{app}\resources\app\flac-support\acquire.cjs') + '" --acquire',
          ExpandConstant('{app}'), SW_SHOWNORMAL, ewWaitUntilTerminated, ResultCode, @FLACOutput);
      end;
    except
      FLACMessage := GetExceptionMessage;
      Log(FLACMessage);
    end;
    if Started and ((ResultCode = 0) or (ResultCode = 10)) then
    begin
      if not WizardSilent then MsgBox(FLACMessage, mbInformation, MB_OK);
      Exit;
    end;
    Log('Optional FLAC acquisition did not complete. CuePoint installation remains valid.');
    if WizardSilent then Exit;
  until MsgBox('CuePoint is installed. Optional FLAC support was not added.' + #13#10 + FLACMessage + #13#10#13#10 +
    'Choose Retry to try again, or Cancel to continue without adding FLAC. You can use Install FLAC Support.bat or the manual instructions in README.txt later.', mbError, MB_RETRYCANCEL) <> IDRETRY;
end;

function InitializeUninstall(): Boolean;
begin
  Result := ApplicationIdle(ExpandConstant('{app}'));
  if not Result then
    MsgBox('Close all CuePoint editions and allow active operations to finish before uninstalling. No processes will be terminated.', mbError, MB_OK);
end;
