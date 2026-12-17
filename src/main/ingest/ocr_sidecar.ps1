# 文明火种 · OCR 侧车（第 15 期，Windows 内置文字识别）
#
# 为什么不引第三方 OCR 依赖：
# Windows 10/11 自带 Windows.Media.Ocr（系统级 OCR 引擎，支持 zh-Hans-CN），
# 不下载模型、不装 pip 包、离线可用；中文识别效果对扫描书页够用。
# 换引擎时只换这个脚本（或参数），主进程不用动 —— 与转写侧车同一套思路。
#
# 调用方式（由主进程 src/main/ingest/ocr.ts 拼参数）：
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File ocr_sidecar.ps1 \
#       -Manifest <输入清单 JSON> -Output <结果 JSON>
#
# 输入清单 JSON：{ "language": "zh-Hans-CN", "images": ["a.png", "b.png"] }
# 输出结果 JSON：{ "pages": [{ "image": "...", "lines": ["..."], "text": "..." }] }
# 进度：stdout 每行 `PROGRESS <0~1>`
# 失败：退出码非 0，错误打到 stderr（主进程原样转成任务失败原因）

param(
    [Parameter(Mandatory = $true)][string]$Manifest,
    [Parameter(Mandatory = $true)][string]$Output
)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]

# IAsyncOperation<T> → .NET Task<T>，同步等待（PowerShell 5.1 没有 await）
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    $netTask.Result
}

function Emit-Progress([double]$Value) {
    $v = [Math]::Max(0.0, [Math]::Min(1.0, $Value))
    [Console]::Out.WriteLine(("PROGRESS {0:F4}" -f $v))
    [Console]::Out.Flush()
}

try {
    $cfg = Get-Content -Raw -Encoding UTF8 $Manifest | ConvertFrom-Json
    $images = @($cfg.images)
    if ($images.Count -eq 0) { throw '清单里没有图片' }

    $langTag = if ($cfg.language) { [string]$cfg.language } else { 'zh-Hans-CN' }
    $lang = New-Object Windows.Globalization.Language($langTag)
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
    if ($null -eq $engine) {
        # 用户没装该语言包：退回系统当前用户语言，再不行报错
        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    }
    if ($null -eq $engine) {
        throw "系统没有可用的 OCR 语言包（试过 $langTag）。请在 Windows 设置 → 时间和语言 → 语言里添加中文/英文。"
    }

    $results = @()
    for ($i = 0; $i -lt $images.Count; $i++) {
        $imgPath = [string]$images[$i]
        try {
            $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($imgPath)) ([Windows.Storage.StorageFile])
            $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
            $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
            $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
            $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])

            $lines = @()
            foreach ($line in $result.Lines) { $lines += [string]$line.Text }
            $results += [ordered]@{
                image = $imgPath
                lines = $lines
                text  = ($lines -join "`n")
            }
        }
        catch {
            $results += [ordered]@{
                image = $imgPath
                lines = @()
                text  = ''
                error = $_.Exception.Message
            }
        }
        # 释放 WinRT 对象（否则大 PDF 多页会累积内存）。
        # 必须单独 try：PowerShell 对 WinRT 类型的 Dispose 投影不一致，
        # 有的类型没有 Dispose 方法；释放失败绝不能覆盖上面已经识别出的文字。
        try {
            if ($bitmap -ne $null -and $bitmap.PSObject.Methods['Dispose']) { $bitmap.Dispose() }
            if ($decoder -ne $null -and $decoder.PSObject.Methods['Dispose']) { $decoder.Dispose() }
            if ($stream -ne $null -and $stream.PSObject.Methods['Dispose']) { $stream.Dispose() }
        } catch { }
        Emit-Progress (($i + 1) / $images.Count)
    }

    $json = ConvertTo-Json -InputObject @{ pages = $results } -Depth 6 -Compress
    [System.IO.File]::WriteAllText($Output, $json, (New-Object System.Text.UTF8Encoding($false)))
    Emit-Progress 1.0
    exit 0
}
catch {
    [Console]::Error.WriteLine(('OCR 失败：' + $_.Exception.Message))
    exit 1
}
