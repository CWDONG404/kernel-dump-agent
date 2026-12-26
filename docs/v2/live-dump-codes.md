# 内核实时转储专用码

有诊断码的内核转储也可能来自仍在运行的系统。微软的[内核实时转储说明和代码表](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/kernel-live-dump-code-reference)指出，系统可以在采集后继续运行。此类快照也可以采用小型或完整内核转储的形式。转储大小、文件路径和是否存在非零代码都不足以单独确认蓝屏。

## 判定边界

- [liveOnly](../../src/shared/v2/live.ts) 只检查代码是否与下表精确匹配。匹配表示微软将该码用于实时转储，不能用它证明系统在本次采集时停止。仍可检查记录的线程、模块与事件，不能仅凭采集时的当前栈提名责任驱动。
- 未命中表示这份清单不能确认该码专用于实时转储。微软在[同一张表末尾](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/kernel-live-dump-code-reference#kernel-live-dump-codes)明确列出兼有两种用途的 `0x124`、`0x144`、`0x164`，三个值始终返回 `false`。若缺少独立证据，不应单凭这些值断言发生了蓝屏。
- 不从低位、显示名称或相邻代码外推。例如 `0x117` 列在表内，[0x116](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x116---video-tdr-failure) 要另行解释。专用码同样不能证明整台机器此前或此后从未崩溃。[0x175](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x175--previous-fatal-abnormal-reset-error) 就可能用于记录前一次异常重置的资料。

联合分析中还需区分采集方式和异常类型。比如两份 [0x1E 转储](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x1e--kmode-exception-not-handled) 的参数 2 可以指向同一位置。若参数 1 记录了不同的异常码，保留这一差异，不能仅凭位置相同就当作同一次异常。

## 已逐项核对的代码

2026-12-26 按 Microsoft Learn 总表核对了 48 个专用码及其各自的定义页。各页均明确限定为实时转储，或像 `0x15E` 一样明确说明该情形下 NDIS 不触发系统停止。以下链接指向对应的官方定义。新增代码前应再次核对单项定义及双用途清单。

| 代码及微软说明 | 官方名称 |
| --- | --- |
| [0xAB](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0xab--session-has-valid-pool-on-exit) | `SESSION_HAS_VALID_POOL_ON_EXIT` |
| [0x117](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x117---video-tdr-timeout-detected) | `VIDEO_TDR_TIMEOUT_DETECTED` |
| [0x141](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x141---video-engine-timeout-detected) | `VIDEO_ENGINE_TIMEOUT_DETECTED` |
| [0x142](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x142--video-tdr-application-blocked) | `VIDEO_TDR_APPLICATION_BLOCKED` |
| [0x156](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x156--winsock-detected-hung-closesocket-livedump) | `WINSOCK_DETECTED_HUNG_CLOSESOCKET_LIVEDUMP` |
| [0x15C](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x15c--pdc-watchdog-timeout-livedump) | `PDC_WATCHDOG_TIMEOUT_LIVEDUMP` |
| [0x15D](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x15d-soc-subsystem-failure-livedump) | `SOC_SUBSYSTEM_FAILURE_LIVEDUMP` |
| [0x15E](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x15e-bugcode-ndis-driver-live-dump) | `BUGCODE_NDIS_DRIVER_LIVE_DUMP` |
| [0x15F](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x15f--connected-standby-watchdog-timeout-livedump) | `CONNECTED_STANDBY_WATCHDOG_TIMEOUT_LIVEDUMP` |
| [0x161](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x161--live-system-dump) | `LIVE_SYSTEM_DUMP` |
| [0x165](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x165--cluster-csv-staus-io-timeout-livedump) | `CLUSTER_CSV_STATUS_IO_TIMEOUT_LIVEDUMP` |
| [0x166](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x166--cluster-resource-call-timeout-livedump) | `CLUSTER_RESOURCE_CALL_TIMEOUT_LIVEDUMP` |
| [0x167](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x167--cluster-csv-snapshot-device-info-timeout-livedump) | `CLUSTER_CSV_SNAPSHOT_DEVICE_INFO_TIMEOUT_LIVEDUMP` |
| [0x168](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x168--cluster-csv-state-transition-timeout-livedump) | `CLUSTER_CSV_STATE_TRANSITION_TIMEOUT_LIVEDUMP` |
| [0x169](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x169--cluster-csv-volume-arival-livedump) | `CLUSTER_CSV_VOLUME_ARRIVAL_LIVEDUMP` |
| [0x16A](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x16a--cluster-csv-volume-removal-livedump) | `CLUSTER_CSV_VOLUME_REMOVAL_LIVEDUMP` |
| [0x16B](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x16b--cluster-csv-cluster-watchdog-livedump) | `CLUSTER_CSV_CLUSTER_WATCHDOG_LIVEDUMP` |
| [0x16F](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x16f--cluster-csv-state-transistion-interval-livedump) | `CLUSTER_CSV_STATE_TRANSITION_INTERVAL_TIMEOUT_LIVEDUMP` |
| [0x175](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x175--previous-fatal-abnormal-reset-error) | `PREVIOUS_FATAL_ABNORMAL_RESET_ERROR` |
| [0x179](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x179--cluster-clusport-status-io-timeout-livedump) | `CLUSTER_CLUSPORT_STATUS_IO_TIMEOUT_LIVEDUMP` |
| [0x17C](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x17c--pdc-lock-watchdog-livedump) | `PDC_LOCK_WATCHDOG_LIVEDUMP` |
| [0x17D](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x17d-unexpected-revocation-livedump) | `PDC_UNEXPECTED_REVOCATION_LIVEDUMP` |
| [0x187](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x187--video-dwminit-timeout-fallback-bdd) | `VIDEO_DWMINIT_TIMEOUT_FALLBACK_BDD` |
| [0x188](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x188--cluster-csvfs-livedump) | `CLUSTER_CSVFS_LIVEDUMP` |
| [0x190](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x190--win32k-critical-failure-livedump) | `WIN32K_CRITICAL_FAILURE_LIVEDUMP` |
| [0x193](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x193--video-dxgkrnl-livedump) | `VIDEO_DXGKRNL_LIVEDUMP` |
| [0x195](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x195--smb-server-livedump) | `SMB_SERVER_LIVEDUMP` |
| [0x198](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x198--ufx-livedump) | `UFX_LIVEDUMP` |
| [0x19D](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x19d--cluster-svhdx-livedump) | `CLUSTER_SVHDX_LIVEDUMP` |
| [0x1A1](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x1a1--win32k-callout-watchdog-livedump) | `WIN32K_CALLOUT_WATCHDOG_LIVEDUMP` |
| [0x1A3](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x1a3--call-has-not-returned-watchdog-timeout-livedump) | `CALL_HAS_NOT_RETURNED_WATCHDOG_TIMEOUT_LIVEDUMP` |
| [0x1A4](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x1a4--drips-sw-hw-divergence-livedump) | `DRIPS_SW_HW_DIVERGENCE_LIVEDUMP` |
| [0x1A5](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x1a5--usb-drips-blocker-surprise-removal-livedump) | `USB_DRIPS_BLOCKER_SURPRISE_REMOVAL_LIVEDUMP` |
| [0x1A6](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x1a6--bluetooth-error-recovery-livedump) | `BLUETOOTH_ERROR_RECOVERY_LIVEDUMP` |
| [0x1A7](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x1a7--smb-redirector-livedump) | `SMB_REDIRECTOR_LIVEDUMP` |
| [0x1A8](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x1a8--video-dxgkrnl-black-screen-livedump) | `VIDEO_DXGKRNL_BLACK_SCREEN_LIVEDUMP` |
| [0x1A9](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x1a9--directed-fx-transition-livedump) | `DIRECTED_FX_TRANSITION_LIVEDUMP` |
| [0x1B0](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x1b0--video-miniport-failed-livedump) | `VIDEO_MINIPORT_FAILED_LIVEDUMP` |
| [0x1B8](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x1b8--video-miniport-black-screen-livedump) | `VIDEO_MINIPORT_BLACK_SCREEN_LIVEDUMP` |
| [0x1C4](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x1c4--driver-verifier-detected-violation-livedump) | `DRIVER_VERIFIER_DETECTED_VIOLATION_LIVEDUMP` |
| [0x1C5](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x1c5--io-threadpool-deadlock-livedump) | `IO_THREADPOOL_DEADLOCK_LIVEDUMP` |
| [0x1C9](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x1c9--user-mode-health-monitor-livedump) | `USER_MODE_HEALTH_MONITOR_LIVEDUMP` |
| [0x1CC](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x1cc--exresource-timeout-livedump) | `EXRESOURCE_TIMEOUT_LIVEDUMP` |
| [0x1D1](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x1d1--telemetry-asserts-livedump) | `TELEMETRY_ASSERTS_LIVEDUMP` |
| [0x1D4](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x1d4--ucmusci-livedump) | `UCMUCSI_LIVEDUMP` |
| [0x1E1](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x1e1--device-diagnostic-log-livedump) | `DEVICE_DIAGNOSTIC_LOG_LIVEDUMP` |
| [0x1F5](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x1f5--application-hang-kernel-livedump) | `APPLICATION_HANG_KERNEL_LIVEDUMP` |
| [0x21C8](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x21c8--manually-initiated-blackscreen-hotkey-live-dump) | `MANUALLY_INITIATED_BLACKSCREEN_HOTKEY_LIVE_DUMP` |

## 离线回归

执行 `node.exe --import tsx --test tests/v2-live-codes.test.ts`。测试按使用场景独立列出已确认的编号，在 0 到 65535 范围内逐值对照，并覆盖双用途码、带高位的近似值和无效数值。测试不访问网络或任何转储文件，仅验证分类函数。具体样本是否完整、调试器是否能打开，以及事件前后的系统状态需分别核实。
