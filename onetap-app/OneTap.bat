@echo off
set "SELF=%~f0"
powershell -NoProfile -STA -ExecutionPolicy Bypass -Command "$s=Get-Content -LiteralPath $env:SELF -Raw; iex $s.Substring($s.LastIndexOf('#PS#')+4)" || pause & exit /b
#PS#
$VERSAO = "0.1.0"
$SERVIDOR = "__SERVIDOR__"
$CHAVE = "__CHAVE__"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Get-Bytes($rota) {
  $w = New-Object Net.WebClient
  $w.Headers.Add("X-OneTap-Key", $CHAVE)
  return ,$w.DownloadData("$SERVIDOR$rota")
}
function Get-Info { [Text.Encoding]::UTF8.GetString((Get-Bytes "/api/onetap/version")) | ConvertFrom-Json }
function Get-Sha($bytes) { -join ([Security.Cryptography.SHA256]::Create().ComputeHash($bytes) | ForEach-Object { $_.ToString("x2") }) }
function Install-Update($info, $destino) {
  $bytes = Get-Bytes "/api/onetap/file"
  if ((Get-Sha $bytes) -ne $info.sha256) { throw "Arquivo baixado nao confere. Nada foi alterado." }
  [IO.File]::WriteAllBytes($destino, $bytes)
}
if ($env:ONETAP_TESTE) { return }

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
$ouro = [Drawing.Color]::FromArgb(243, 217, 143)
$janela = New-Object Windows.Forms.Form -Property @{ Text = "OneTap"; ClientSize = "380,230"; StartPosition = "CenterScreen"; FormBorderStyle = "FixedSingle"; MaximizeBox = $false; BackColor = [Drawing.Color]::FromArgb(26, 19, 10); ForeColor = $ouro }
$titulo = New-Object Windows.Forms.Label -Property @{ Text = "ONETAP  v$VERSAO"; Font = (New-Object Drawing.Font("Segoe UI", 18, [Drawing.FontStyle]::Bold)); TextAlign = "MiddleCenter"; Location = "0,20"; Size = "380,44" }
$status = New-Object Windows.Forms.Label -Property @{ Text = "Verificando atualizacao..."; TextAlign = "MiddleCenter"; Location = "15,80"; Size = "350,70" }
$botao = New-Object Windows.Forms.Button -Property @{ Text = "Atualizar"; Location = "120,165"; Size = "140,40"; FlatStyle = "Flat"; BackColor = [Drawing.Color]::FromArgb(217, 173, 79); ForeColor = [Drawing.Color]::Black; Visible = $false }
$janela.Controls.AddRange(@($titulo, $status, $botao))
$script:info = $null
$janela.Add_Shown({
  $janela.Refresh()
  try {
    $script:info = Get-Info
    if ([version]$script:info.version -gt [version]$VERSAO) { $status.Text = "Nova versao $($script:info.version)`n$($script:info.notes)"; $botao.Visible = $true }
    else { $status.Text = "Voce esta na versao mais nova." }
  } catch { $status.Text = "Nao consegui verificar atualizacao." }
})
$botao.Add_Click({
  try {
    $botao.Enabled = $false; $status.Text = "Atualizando..."; $janela.Refresh()
    Install-Update $script:info $env:SELF
    Start-Process -FilePath $env:SELF
    $janela.Close()
  } catch { $status.Text = "Falhou: $($_.Exception.Message)"; $botao.Enabled = $true }
})
[void]$janela.ShowDialog()
