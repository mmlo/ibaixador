#ifndef MyAppVersion
  #define MyAppVersion "1.6.3"
#endif
#ifndef StagingExtDir
  #define StagingExtDir "..\..\dist\_exe_staging\extension"
#endif

[Setup]
AppId={{B47D2E91-8A3F-4C62-9E15-3A8C1F4D7B20}
AppName=iBaixador
AppVersion={#MyAppVersion}
AppVerName=iBaixador v{#MyAppVersion}
AppPublisher=iBaixador
AppPublisherURL=https://t.me/iBaixadorBOT
AppSupportURL=https://t.me/iBaixador
AppUpdatesURL=https://t.me/iBaixadorBOT
DefaultDirName={localappdata}\iBaixador
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=..\..\dist
OutputBaseFilename=iBaixador-v{#MyAppVersion}-Setup
SetupIconFile=ibaixador.ico
WizardSmallImageFile=wizard-small.bmp
UninstallDisplayIcon={app}\ibaixador.ico
UninstallDisplayName=iBaixador (Extensão + Helper Local)
InfoBeforeFile=info-before.txt
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
WizardSizePercent=115,115

[Languages]
Name: "brazilianportuguese"; MessagesFile: "compiler:Languages\BrazilianPortuguese.isl"

[Types]
Name: "full"; Description: "Instalação Completa (Extensão + Companion Helper + Python 3 + yt-dlp + FFmpeg + Deno)"
Name: "extensiononly"; Description: "Apenas a Extensão (Mais leve — imagens, GIFs, MP4 direto e X.com)"
Name: "custom"; Description: "Personalizada — escolher cada aplicativo manualmente"; Flags: iscustom

[Components]
Name: "extension"; Description: "iBaixador — Extensão para Navegadores (obrigatório)"; Types: full extensiononly custom; Flags: fixed
Name: "helper"; Description: "Companion Helper Local (serviço 127.0.0.1:47891)"; Types: full
Name: "helper\python"; Description: "Python 3 (Portátil) — Motor que executa o Companion Helper"; Types: full
Name: "helper\ytdlp"; Description: "yt-dlp — Baixar YouTube, Reddit, Vimeo e 1000+ sites"; Types: full
Name: "helper\ffmpeg"; Description: "FFmpeg — Unir vídeo+áudio 1080p/4K, converter MP3 e cortar trechos"; Types: full
Name: "helper\deno"; Description: "Deno (Runtime JS) — Resolver desafios anti-bot do YouTube no yt-dlp"; Types: full

[Files]
Source: "{#StagingExtDir}\*"; DestDir: "{app}\extension"; Flags: ignoreversion recursesubdirs createallsubdirs; Components: extension
Source: "..\..\helper\ibaixador_helper.py"; DestDir: "{app}\helper"; Flags: ignoreversion; Components: helper
Source: "install-deps.ps1"; DestDir: "{app}\scripts"; Flags: ignoreversion
Source: "..\guia-instalacao.template.html"; DestDir: "{app}\scripts"; Flags: ignoreversion
Source: "ibaixador.ico"; DestDir: "{app}"; Flags: ignoreversion

[Run]
Filename: "powershell.exe"; Parameters: "{code:GetDepsArgs}"; StatusMsg: "Baixando e configurando os aplicativos selecionados (aguarde)..."; Flags: waituntilterminated; Check: ShouldShowDepsWindow
Filename: "powershell.exe"; Parameters: "{code:GetDepsArgs}"; StatusMsg: "Finalizando configuração da extensão..."; Flags: runhidden waituntilterminated; Check: ShouldHideDepsWindow
Filename: "{app}\guia-instalacao.html"; Description: "Abrir o Guia Visual de Ativação no navegador (3 passos)"; Flags: postinstall nowait shellexec skipifsilent
Filename: "explorer.exe"; Parameters: """{app}\extension"""; Description: "Abrir a pasta da extensão no Explorador de Arquivos"; Flags: postinstall nowait skipifsilent unchecked

[UninstallRun]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\scripts\install-deps.ps1"" -InstallDir ""{app}"" -Uninstall -Silent"; Flags: runhidden waituntilterminated; RunOnceId: "iBaixadorStopHelper"

[UninstallDelete]
Type: filesandordirs; Name: "{app}\bin"
Type: filesandordirs; Name: "{app}\python"
Type: filesandordirs; Name: "{app}\helper"
Type: filesandordirs; Name: "{app}\extension"
Type: filesandordirs; Name: "{app}\scripts"
Type: files; Name: "{app}\guia-instalacao.html"
Type: files; Name: "{app}\version.txt"
Type: dirifempty; Name: "{app}"

[Code]
var
  ReasonTitleLabel: TNewStaticText;
  ReasonMemo: TNewMemo;
  IsUpdateInstall: Boolean;
  PrevVersionStr: String;

function FindExecutableInPath(ExeName: String): Boolean;
var
  PathEnv, DirPart: String;
  SemiPos: Integer;
begin
  Result := False;
  if FileExists(ExpandConstant('{localappdata}\iBaixador\bin\') + ExeName) then
  begin
    Result := True;
    Exit;
  end;
  if FileExists(ExpandConstant('{localappdata}\iBaixador\python\') + ExeName) then
  begin
    Result := True;
    Exit;
  end;
  if FileExists(ExpandConstant('{localappdata}\Microsoft\WinGet\Links\') + ExeName) then
  begin
    Result := True;
    Exit;
  end;
  if FileExists('C:\ProgramData\chocolatey\bin\' + ExeName) then
  begin
    Result := True;
    Exit;
  end;

  PathEnv := GetEnv('PATH');
  while Length(PathEnv) > 0 do
  begin
    SemiPos := Pos(';', PathEnv);
    if SemiPos > 0 then
    begin
      DirPart := Trim(Copy(PathEnv, 1, SemiPos - 1));
      Delete(PathEnv, 1, SemiPos);
    end
    else
    begin
      DirPart := Trim(PathEnv);
      PathEnv := '';
    end;
    if (Length(DirPart) > 0) and FileExists(AddBackslash(DirPart) + ExeName) then
    begin
      Result := True;
      Exit;
    end;
  end;
end;

function GetComponentReason(Idx: Integer): String;
begin
  case Idx of
    0: Result := 'MOTIVO (Extensão iBaixador — Obrigatório):' + #13#10 +
                 'É a extensão principal para Chrome, Brave, Edge, Opera e Vivaldi. ' +
                 'Funciona sozinha para listar e baixar imagens, GIFs, MP4s diretos, capturar posts do X.com em PNG e salvar Favoritos offline.';
    1: Result := 'MOTIVO (Companion Helper Local — Opcional):' + #13#10 +
                 'Serviço leve em segundo plano (127.0.0.1:47891) que conecta o navegador às ferramentas de linha de comando abaixo. ' +
                 'Sem ele, o iBaixador continua funcionando normalmente para imagens, GIFs, X.com e vídeos MP4 diretos.';
    2: Result := 'MOTIVO (Python 3 Portátil — Necessário para o Helper):' + #13#10 +
                 'É o motor que executa o script ibaixador_helper.py em segundo plano. ' +
                 'Instalado de forma portátil dentro da pasta do iBaixador, sem alterar o sistema nem exigir privilégio de Administrador.';
    3: Result := 'MOTIVO (yt-dlp — Downloads de 1000+ sites):' + #13#10 +
                 'Permite extrair e baixar vídeos e áudios de sites com players adaptativos ou protegidos como YouTube, Reddit, Vimeo, Twitch e similares.';
    4: Result := 'MOTIVO (FFmpeg — Qualidade máxima, MP3 e recorte de trechos):' + #13#10 +
                 'Une vídeo + áudio separados em MP4 (1080p/4K do YouTube/Reddit), extrai áudio MP3 e realiza o recorte exato de trechos (Início : Fim) no Player.';
    5: Result := 'MOTIVO (Deno Runtime JS — Recomendado para YouTube):' + #13#10 +
                 'Usado pelo yt-dlp para resolver desafios JavaScript anti-bot em vídeos modernos do YouTube, evitando falhas de extração.';
  else
    Result := 'Clique em qualquer item acima para ler o motivo detalhado. Resumo rápido:' + #13#10 +
              '• Companion Helper + Python 3: executa o servidor local (127.0.0.1:47891).' + #13#10 +
              '• yt-dlp: baixa YouTube, Reddit, Vimeo e 1000+ sites.' + #13#10 +
              '• FFmpeg: une vídeo+áudio 1080p/4K, extrai MP3 e recorta trechos (Início:Fim).' + #13#10 +
              '• Deno: resolve desafios anti-bot do YouTube no yt-dlp.';
  end;
end;

procedure UpdateReasonBox(Sender: TObject);
begin
  if Assigned(ReasonMemo) then
    ReasonMemo.Text := GetComponentReason(WizardForm.ComponentsList.ItemIndex);
end;

procedure InitializeWizard();
begin
  IsUpdateInstall := False;
  PrevVersionStr := '';

  WizardForm.ComponentsList.Height := ScaleY(122);

  ReasonTitleLabel := TNewStaticText.Create(WizardForm.SelectComponentsPage);
  ReasonTitleLabel.Parent := WizardForm.SelectComponentsPage;
  ReasonTitleLabel.Left := WizardForm.ComponentsList.Left;
  ReasonTitleLabel.Top := WizardForm.ComponentsList.Top + WizardForm.ComponentsList.Height + ScaleY(8);
  ReasonTitleLabel.Width := WizardForm.ComponentsList.Width;
  ReasonTitleLabel.Height := ScaleY(16);
  ReasonTitleLabel.Font.Style := [fsBold];
  ReasonTitleLabel.Anchors := [akLeft, akTop, akRight];
  ReasonTitleLabel.Caption := 'Motivo — Por que instalar este componente? (clique em um item acima):';

  ReasonMemo := TNewMemo.Create(WizardForm.SelectComponentsPage);
  ReasonMemo.Parent := WizardForm.SelectComponentsPage;
  ReasonMemo.Left := WizardForm.ComponentsList.Left;
  ReasonMemo.Top := ReasonTitleLabel.Top + ReasonTitleLabel.Height + ScaleY(4);
  ReasonMemo.Width := WizardForm.ComponentsList.Width;
  ReasonMemo.Height := WizardForm.ComponentsDiskSpaceLabel.Top - ReasonMemo.Top - ScaleY(8);
  if ReasonMemo.Height < ScaleY(60) then
    ReasonMemo.Height := ScaleY(60);
  ReasonMemo.ReadOnly := True;
  ReasonMemo.ScrollBars := ssVertical;
  ReasonMemo.WordWrap := True;
  ReasonMemo.Color := clBtnFace;
  ReasonMemo.Anchors := [akLeft, akTop, akRight, akBottom];
  ReasonMemo.Text := GetComponentReason(-1);

  WizardForm.ComponentsList.OnClick := @UpdateReasonBox;
  WizardForm.ComponentsList.OnClickCheck := @UpdateReasonBox;

  if WizardForm.ComponentsList.Items.Count >= 6 then
  begin
    if FindExecutableInPath('python.exe') or FindExecutableInPath('pythonw.exe') then
      WizardForm.ComponentsList.ItemCaption[2] := WizardForm.ComponentsList.ItemCaption[2] + ' [já encontrado no PC]';
    if FindExecutableInPath('yt-dlp.exe') then
      WizardForm.ComponentsList.ItemCaption[3] := WizardForm.ComponentsList.ItemCaption[3] + ' [já encontrado no PC]';
    if FindExecutableInPath('ffmpeg.exe') then
      WizardForm.ComponentsList.ItemCaption[4] := WizardForm.ComponentsList.ItemCaption[4] + ' [já encontrado no PC]';
    if FindExecutableInPath('deno.exe') then
      WizardForm.ComponentsList.ItemCaption[5] := WizardForm.ComponentsList.ItemCaption[5] + ' [já encontrado no PC]';
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  ExtPath, VerFile: String;
  PrevAnsi: AnsiString;
begin
  if CurStep = ssInstall then
  begin
    ExtPath := ExpandConstant('{app}\extension');
    VerFile := ExpandConstant('{app}\version.txt');
    if FileExists(ExtPath + '\manifest.json') then
    begin
      IsUpdateInstall := True;
      if FileExists(VerFile) and LoadStringFromFile(VerFile, PrevAnsi) then
        PrevVersionStr := Trim(String(PrevAnsi));
      DelTree(ExtPath, True, True, True);
    end;
  end
  else if CurStep = ssPostInstall then
  begin
    SaveStringToFile(ExpandConstant('{app}\version.txt'), '{#MyAppVersion}' + #13#10, False);
  end;
end;

function HasDownloadableDeps(): Boolean;
begin
  Result :=
    WizardIsComponentSelected('helper\python') or
    WizardIsComponentSelected('helper\ytdlp') or
    WizardIsComponentSelected('helper\ffmpeg') or
    WizardIsComponentSelected('helper\deno');
end;

function ShouldShowDepsWindow(): Boolean;
begin
  Result := HasDownloadableDeps() and (not WizardSilent());
end;

function ShouldHideDepsWindow(): Boolean;
begin
  Result := not ShouldShowDepsWindow();
end;

function GetDepsArgs(Param: String): String;
var
  Args: String;
begin
  Args := '-NoProfile -ExecutionPolicy Bypass -File "' + ExpandConstant('{app}\scripts\install-deps.ps1') + '"' +
          ' -InstallDir "' + ExpandConstant('{app}') + '"' +
          ' -AppVersion "{#MyAppVersion}" -RenderGuide';

  if WizardIsComponentSelected('helper') then
    Args := Args + ' -SetupHelper';
  if WizardIsComponentSelected('helper\python') then
    Args := Args + ' -InstallPython';
  if WizardIsComponentSelected('helper\ytdlp') then
    Args := Args + ' -InstallYtDlp';
  if WizardIsComponentSelected('helper\ffmpeg') then
    Args := Args + ' -InstallFfmpeg';
  if WizardIsComponentSelected('helper\deno') then
    Args := Args + ' -InstallDeno';
  if IsUpdateInstall then
  begin
    Args := Args + ' -IsUpdate';
    if Length(PrevVersionStr) > 0 then
      Args := Args + ' -PreviousVersion "' + PrevVersionStr + '"';
  end;
  if WizardSilent() then
    Args := Args + ' -Silent -NoOpen';

  Result := Args;
end;
