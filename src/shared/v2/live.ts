// 仅收录微软在各代码页明确限定为内核实时转储的值。核对依据见 docs/v2/live-dump-codes.md。
// 0x124、0x144、0x164 同时用于实时转储和系统停止，不能据此判断转储来源。
const liveDumpCodes = new Map<number, string>([
  [0xab, 'SESSION_HAS_VALID_POOL_ON_EXIT'],
  [0x117, 'VIDEO_TDR_TIMEOUT_DETECTED'],
  [0x141, 'VIDEO_ENGINE_TIMEOUT_DETECTED'],
  [0x142, 'VIDEO_TDR_APPLICATION_BLOCKED'],
  [0x156, 'WINSOCK_DETECTED_HUNG_CLOSESOCKET_LIVEDUMP'],
  [0x15c, 'PDC_WATCHDOG_TIMEOUT_LIVEDUMP'],
  [0x15d, 'SOC_SUBSYSTEM_FAILURE_LIVEDUMP'],
  [0x15e, 'BUGCODE_NDIS_DRIVER_LIVE_DUMP'],
  [0x15f, 'CONNECTED_STANDBY_WATCHDOG_TIMEOUT_LIVEDUMP'],
  [0x161, 'LIVE_SYSTEM_DUMP'],
  [0x165, 'CLUSTER_CSV_STATUS_IO_TIMEOUT_LIVEDUMP'],
  [0x166, 'CLUSTER_RESOURCE_CALL_TIMEOUT_LIVEDUMP'],
  [0x167, 'CLUSTER_CSV_SNAPSHOT_DEVICE_INFO_TIMEOUT_LIVEDUMP'],
  [0x168, 'CLUSTER_CSV_STATE_TRANSITION_TIMEOUT_LIVEDUMP'],
  [0x169, 'CLUSTER_CSV_VOLUME_ARRIVAL_LIVEDUMP'],
  [0x16a, 'CLUSTER_CSV_VOLUME_REMOVAL_LIVEDUMP'],
  [0x16b, 'CLUSTER_CSV_CLUSTER_WATCHDOG_LIVEDUMP'],
  [0x16f, 'CLUSTER_CSV_STATE_TRANSITION_INTERVAL_TIMEOUT_LIVEDUMP'],
  [0x175, 'PREVIOUS_FATAL_ABNORMAL_RESET_ERROR'],
  [0x179, 'CLUSTER_CLUSPORT_STATUS_IO_TIMEOUT_LIVEDUMP'],
  [0x17c, 'PDC_LOCK_WATCHDOG_LIVEDUMP'],
  [0x17d, 'PDC_UNEXPECTED_REVOCATION_LIVEDUMP'],
  [0x187, 'VIDEO_DWMINIT_TIMEOUT_FALLBACK_BDD'],
  [0x188, 'CLUSTER_CSVFS_LIVEDUMP'],
  [0x190, 'WIN32K_CRITICAL_FAILURE_LIVEDUMP'],
  [0x193, 'VIDEO_DXGKRNL_LIVEDUMP'],
  [0x195, 'SMB_SERVER_LIVEDUMP'],
  [0x198, 'UFX_LIVEDUMP'],
  [0x19d, 'CLUSTER_SVHDX_LIVEDUMP'],
  [0x1a1, 'WIN32K_CALLOUT_WATCHDOG_LIVEDUMP'],
  [0x1a3, 'CALL_HAS_NOT_RETURNED_WATCHDOG_TIMEOUT_LIVEDUMP'],
  [0x1a4, 'DRIPS_SW_HW_DIVERGENCE_LIVEDUMP'],
  [0x1a5, 'USB_DRIPS_BLOCKER_SURPRISE_REMOVAL_LIVEDUMP'],
  [0x1a6, 'BLUETOOTH_ERROR_RECOVERY_LIVEDUMP'],
  [0x1a7, 'SMB_REDIRECTOR_LIVEDUMP'],
  [0x1a8, 'VIDEO_DXGKRNL_BLACK_SCREEN_LIVEDUMP'],
  [0x1a9, 'DIRECTED_FX_TRANSITION_LIVEDUMP'],
  [0x1b0, 'VIDEO_MINIPORT_FAILED_LIVEDUMP'],
  [0x1b8, 'VIDEO_MINIPORT_BLACK_SCREEN_LIVEDUMP'],
  [0x1c4, 'DRIVER_VERIFIER_DETECTED_VIOLATION_LIVEDUMP'],
  [0x1c5, 'IO_THREADPOOL_DEADLOCK_LIVEDUMP'],
  [0x1c9, 'USER_MODE_HEALTH_MONITOR_LIVEDUMP'],
  [0x1cc, 'EXRESOURCE_TIMEOUT_LIVEDUMP'],
  [0x1d1, 'TELEMETRY_ASSERTS_LIVEDUMP'],
  [0x1d4, 'UCMUCSI_LIVEDUMP'],
  [0x1e1, 'DEVICE_DIAGNOSTIC_LOG_LIVEDUMP'],
  [0x1f5, 'APPLICATION_HANG_KERNEL_LIVEDUMP'],
  [0x21c8, 'MANUALLY_INITIATED_BLACKSCREEN_HOTKEY_LIVE_DUMP']
])

// 不能从文件名、目录或代码推断独立的重启事件。
const dualUse = new Map<number, string>([
  [0x124, 'WHEA_UNCORRECTABLE_ERROR'],
  [0x144, 'BUGCODE_USB3_DRIVER'],
  [0x164, 'WIN32K_CRITICAL_FAILURE']
])
const guidance = '核对同机同时间窗的事件、采集来源和重启记录，再判断是否另有系统停止。'

export function diagnostic(code?: number) {
  if (code === undefined) return
  const name = liveDumpCodes.get(code)
  if (name) {
    const graphics = code === 0x117 || code === 0x141 || code === 0x142
    const summary =
      '这是内核实时转储专用的诊断码。仅凭这份快照无法认定发生了蓝屏，采集时的 CPU 栈也不能证明驱动责任。'
    const next = graphics ? '对照同一时段的显示超时、设备恢复和重启记录，区分图形超时与系统停止。' : guidance
    const headline =
      code === 0x142
        ? '图形访问受限的内核实时转储'
        : graphics
          ? '图形超时相关的内核实时转储'
          : '内核实时转储，系统停止尚未证实'
    return { name, headline, summary, next, kind: 'live' as const }
  }
  const shared = dualUse.get(code)
  if (!shared) return
  return {
    name: shared,
    headline: '需核实这份转储的采集方式',
    summary: '此诊断码可用于实时转储或系统停止。仅凭代码和当前栈不能确认蓝屏或驱动责任。',
    next: guidance,
    kind: 'either' as const
  }
}

/** true 仅说明该诊断码专供实时转储。false 不证明这次采集发生了蓝屏。 */
export function liveOnly(code: number): boolean {
  return liveDumpCodes.has(code)
}
