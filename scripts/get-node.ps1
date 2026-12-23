# Sem acentos de proposito: o Windows PowerShell pode ler este arquivo com outra codificacao.
# Baixa o Node.js oficial para .runtime\node, sem instalar nada no Windows. Usado pelo kino.cmd.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$version = '24.24.0'
if ("$env:PROCESSOR_ARCHITECTURE $env:PROCESSOR_ARCHITEW6432" -match 'ARM64') {
  $target = 'win-arm64'
  $sum = 'e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f'
} else {
  $target = 'win-x64'
  $sum = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
}
$runtime = Join-Path (Split-Path $PSScriptRoot) '.runtime'
$temp = Join-Path $runtime 'download'
$node = Join-Path $runtime 'node'
$name = "node-v$version-$target"

try {
  Write-Host "Baixando o Node.js $version so para o KINO..."
  if (Test-Path $temp) { Remove-Item $temp -Recurse -Force }
  New-Item -ItemType Directory -Force $temp | Out-Null
  $zip = Join-Path $temp 'node.zip'
  Invoke-WebRequest -UseBasicParsing "https://nodejs.org/dist/v$version/$name.zip" -OutFile $zip
  if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $sum) { throw 'o arquivo baixado nao confere com o original' }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [IO.Compression.ZipFile]::ExtractToDirectory($zip, $temp)
  if (Test-Path $node) { Remove-Item $node -Recurse -Force }
  Move-Item (Join-Path $temp $name) $node
} catch {
  Write-Host "X Nao foi possivel preparar o Node.js: $($_.Exception.Message)"
  Write-Host '  Verifique a internet e tente de novo, ou instale em https://nodejs.org'
  exit 1
} finally {
  if (Test-Path $temp) { Remove-Item $temp -Recurse -Force -ErrorAction SilentlyContinue }
}
