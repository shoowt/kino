# Instala ou atualiza o KINO no Windows:
#   irm https://raw.githubusercontent.com/shoowt/kino/main/install.ps1 | iex
# A pasta padrao e kino, na pasta do usuario; para trocar, defina $env:KINO_DIR.
# Sem acentos de proposito: o Windows PowerShell pode ler este arquivo com outra codificacao.
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $repo = 'https://github.com/shoowt/kino'
  $dir = if ($env:KINO_DIR) { $env:KINO_DIR } else { Join-Path $HOME 'kino' }
  $git = Get-Command git -ErrorAction SilentlyContinue

  if ((Test-Path $dir) -and -not (Test-Path (Join-Path $dir 'scripts\launch.mjs')) -and (Get-ChildItem $dir -Force | Select-Object -First 1)) {
    Write-Host "A pasta $dir ja existe e nao e do KINO. Escolha outra com `$env:KINO_DIR."
    $global:LASTEXITCODE = 1
    return
  }

  if (Test-Path (Join-Path $dir '.git')) {
    if (-not $git) { Write-Host 'Instale o git para atualizar o KINO.'; $global:LASTEXITCODE = 1; return }
    Write-Host "Atualizando o KINO em $dir..."
    & git -C $dir pull --quiet --ff-only
    if ($LASTEXITCODE -ne 0) { Write-Host "Nao foi possivel atualizar. Ha alteracoes suas em $dir?"; $global:LASTEXITCODE = 1; return }
  } elseif ($git -and -not (Test-Path $dir)) {
    Write-Host "Baixando o KINO em $dir..."
    & git clone --quiet --depth 1 "$repo.git" $dir
    if ($LASTEXITCODE -ne 0) { Write-Host 'Nao foi possivel baixar o KINO. Verifique a internet.'; $global:LASTEXITCODE = 1; return }
  } else {
    Write-Host "Baixando o KINO em $dir..."
    $temp = Join-Path ([IO.Path]::GetTempPath()) ('kino-' + [guid]::NewGuid().ToString('N'))
    try {
      New-Item -ItemType Directory $temp | Out-Null
      Invoke-WebRequest -UseBasicParsing "$repo/archive/refs/heads/main.zip" -OutFile "$temp\kino.zip"
      Expand-Archive "$temp\kino.zip" $temp
      New-Item -ItemType Directory -Force $dir | Out-Null
      # Ao atualizar, tira o codigo anterior para nao misturar versoes.
      foreach ($old in 'apps\cli\src', 'apps\app\src', 'apps\app\ui', 'packages\engine\src', 'packages\shared\src') {
        if (Test-Path (Join-Path $dir $old)) { Remove-Item (Join-Path $dir $old) -Recurse -Force }
      }
      Copy-Item "$temp\kino-main\*" $dir -Recurse -Force
    } catch {
      Write-Host "Nao foi possivel baixar o KINO: $($_.Exception.Message)"
      $global:LASTEXITCODE = 1
      return
    } finally {
      Remove-Item $temp -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
  & (Join-Path $dir 'kino.cmd') --preparar
}
