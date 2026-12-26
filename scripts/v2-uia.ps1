# Windows UI 自动化。仅检查测试入口启动的窗口，不枚举桌面上其他程序或读取剪贴板。
function Find-KdaElement([Diagnostics.Process]$Instance, [string]$Pattern, [bool]$Button = $false) {
    $expiry = [DateTime]::UtcNow.AddSeconds(35)
    $script:lastLabels = @()
    while ([DateTime]::UtcNow -lt $expiry) {
        $Instance.Refresh()
        if ($Instance.HasExited) {throw ('应用提前退出 ' + $Instance.ExitCode)}
        if ($Instance.MainWindowHandle -ne [IntPtr]::Zero) {
            try {
                $window = [Windows.Automation.AutomationElement]::FromHandle($Instance.MainWindowHandle)
                $elements = $window.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
                $script:lastLabels = @()
                foreach ($element in $elements) {
                    $properties = $element.Current
                    if ($properties.Name -and $script:lastLabels.Count -lt 80) {
                        $script:lastLabels += $properties.Name
                    }
                    if ($properties.Name -notmatch $Pattern) {continue}
                    if ($Button -and (!$properties.IsEnabled -or $properties.ControlType -ne [Windows.Automation.ControlType]::Button)) { continue }
                    return $element
                }
            } catch [Windows.Automation.ElementNotAvailableException] {}
        }
        Start-Sleep -Milliseconds 300
    }
    throw ('等待应用界面超时 ' + $Pattern)
}
function Invoke-KdaButton([Diagnostics.Process]$Instance, [string]$Pattern) {
    $button = Find-KdaElement $Instance $Pattern $true
    $invoke = $button.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
    $invoke.Invoke()
}
function Close-KdaApplication([Diagnostics.Process]$Instance) {
    if (!$Instance.CloseMainWindow() -or !$Instance.WaitForExit(15000)) {throw '应用未响应关闭'}
}
function Test-KdaInteraction {
    $instance = $null
    try {
        Add-Type -AssemblyName UIAutomationTypes
        Add-Type -AssemblyName UIAutomationClient
        $instance = Start-KdaTestApp
        $null = Find-KdaElement $instance '开始实读' $true
        Add-GuestCheck 'first-launch' $true
        Invoke-KdaButton $instance '开始实读'
        $null = Find-KdaElement $instance '异常特征相似，暂缓合并'
        Add-GuestCheck 'dbgeng-lab-initial' $true
        Invoke-KdaButton $instance '补查访问目标'
        $null = Find-KdaElement $instance '访问目标存在差异'
        Add-GuestCheck 'two-sample-investigation' $true
        Close-KdaApplication $instance
        $instance = $null
        $instance = Start-KdaTestApp
        Invoke-KdaButton $instance '^实读演练\s*·\s*同一位置的两次访问异常'
        $null = Find-KdaElement $instance '访问目标存在差异'
        Add-GuestCheck 'history-after-restart' $true
        Close-KdaApplication $instance
        $instance = $null
    } finally {
        if ($null -ne $instance -and !$instance.HasExited) {
            $null = $instance.CloseMainWindow()
            if (!$instance.WaitForExit(5000) -and !$instance.HasExited) {
                # 测试直接创建并持有的进程对象。禁止根据名称清理其他案件实例。
                $instance.Kill()
            }
        }
    }
}
