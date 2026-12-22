# Zero-dependency static HTTP server for BillVault (Windows PowerShell)
param(
    [int]$Port = 8080,
    [switch]$OpenBrowser
)

$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Prefix = "http://localhost:$Port/"

$MimeTypes = @{
    ".html" = "text/html; charset=utf-8"
    ".css"  = "text/css; charset=utf-8"
    ".js"   = "application/javascript; charset=utf-8"
    ".mjs"  = "application/javascript; charset=utf-8"
    ".json" = "application/json; charset=utf-8"
    ".svg"  = "image/svg+xml"
    ".png"  = "image/png"
    ".jpg"  = "image/jpeg"
    ".jpeg" = "image/jpeg"
    ".webp" = "image/webp"
    ".ico"  = "image/x-icon"
    ".pdf"  = "application/pdf"
}

$Listener = New-Object System.Net.HttpListener
$Listener.Prefixes.Add($Prefix)

try {
    $Listener.Start()
} catch {
    Write-Error "Could not start server on $Prefix. Is port $Port already in use? Try: .\start-server.ps1 -Port 8085"
    exit 1
}

Write-Host "BillVault is running at $Prefix" -ForegroundColor Green
Write-Host "Serving directory: $RootDir" -ForegroundColor DarkGray
Write-Host "Press Ctrl+C to stop." -ForegroundColor Yellow

if ($OpenBrowser) {
    Start-Process $Prefix
}

try {
    while ($Listener.IsListening) {
        $Context = $Listener.GetContext()
        $Request = $Context.Request
        $Response = $Context.Response

        $RawPath = $Request.Url.AbsolutePath
        if ($RawPath -eq "/" -or [string]::IsNullOrWhiteSpace($RawPath)) {
            $RawPath = "/index.html"
        }

        $SafeRel = [Uri]::UnescapeDataString($RawPath).TrimStart("/") -replace "/", "\"
        $FullPath = [System.IO.Path]::GetFullPath((Join-Path $RootDir $SafeRel))

        # Prevent directory traversal outside app root
        if (-not $FullPath.StartsWith($RootDir, [System.StringComparison]::OrdinalIgnoreCase)) {
            $Response.StatusCode = 403
            $Response.Close()
            continue
        }

        try {
            if ((Test-Path $FullPath -PathType Leaf)) {
                $Ext = [System.IO.Path]::GetExtension($FullPath).ToLowerInvariant()
                $Response.ContentType = if ($MimeTypes.ContainsKey($Ext)) { $MimeTypes[$Ext] } else { "application/octet-stream" }
                $Response.Headers.Add("Cache-Control", "no-cache")
                $Bytes = [System.IO.File]::ReadAllBytes($FullPath)
                $Response.ContentLength64 = $Bytes.Length
                $Response.StatusCode = 200
                $Response.OutputStream.Write($Bytes, 0, $Bytes.Length)
            } else {
                $Response.StatusCode = 404
                $Msg = [System.Text.Encoding]::UTF8.GetBytes("404 Not Found")
                $Response.OutputStream.Write($Msg, 0, $Msg.Length)
            }
        } catch {
            # Ignore aborted client connections so the server stays running
        } finally {
            try { $Response.Close() } catch {}
        }
    }
} finally {
    $Listener.Stop()
    $Listener.Close()
}
