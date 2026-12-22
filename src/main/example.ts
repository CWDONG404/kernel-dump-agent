import { EXAMPLE_FILE, EXAMPLE_ID } from '../shared/constants'
import type { AnalysisEvent, Evidence, SessionSummary } from '../shared/contracts'
import { redactEvidence } from './redaction'
import { buildLocalReport } from './report'

// 虚构设备和调试器转录。用于试用、文档截图和回归，不访问用户目录或服务商。
export function createExample(): SessionSummary {
  const time = (s: number) => new Date(Date.UTC(2026, 0, 2, 2, 15, s)).toISOString()
  const dump = {
    fileName: EXAMPLE_FILE, path: '', size: 0, fingerprint: '', lastModified: time(0),
    architecture: 'x64', dumpClass: 'kernel dump'
  }
  const entries: [Evidence['category'], string, string, string][] = [
    ['bugcheck', '停止码与参数', '.bugcheck', `Bugcheck code 0000009F
Arguments 00000000\`00000003 ffffa104\`00000080 ffffc500\`00000030 ffffa104\`00000530`],
    ['symbols', '符号加载', '.reload', `Kernel symbols loaded
WARNING: samplebus.sys — private symbols unavailable`],
    ['system', '目标系统', 'vertarget', 'Windows 11 Kernel Version 26100 MP (8 procs) Free x64'],
    ['stack', '故障线程调用栈', 'kv', ` #   Call Site
00   nt!KeBugCheckEx
01   nt!PopIrpWatchdogBugcheck+0x1f2
02   nt!PopIrpWatchdog+0xac
03   nt!KiProcessExpiredTimerList+0x118
04   nt!KiRetireDpcList+0x7d
05   nt!KiIdleLoop+0x59`],
    ['diagnostic', '自动分析摘要', '!analyze -v', `DRIVER_POWER_STATE_FAILURE (9f)
A driver has failed to complete a power IRP within a specific time.
Arg1: 3, A device object has been blocking an IRP for too long
Probably caused by : samplebus.sys
IMAGE_NAME: samplebus.sys`],
    ['diagnostic', '待完成的电源请求', '!poaction', `Power Action: Resume from sleep
Outstanding power IRPs
  IRP                PDO                Device
  ffffa104\`00000530  ffffa104\`00000080  \\Driver\\SampleBus
  IRP_MJ_POWER / IRP_MN_SET_POWER     Pending`],
    ['modules', '已加载模块', 'lm t n', `start             end               module name
fffff800\`15000000  fffff800\`15c30000  nt
fffff800\`21600000  fffff800\`21645000  samplebus
fffff800\`22b00000  fffff800\`22b89000  ACPI`]
  ]
  const evidence = redactEvidence(entries.map(([category, title, command, content], index) => ({
    id: 'ev-' + String(index + 1).padStart(3, '0'), category, title, command, content,
    redactedContent: '', shareByDefault: [0, 3, 4, 5].includes(index), createdAt: time(index + 1)
  })))
  const report = buildLocalReport(EXAMPLE_ID, dump, evidence)
  report.generatedAt = time(9)
  report.synthetic = true
  report.summary = '系统从睡眠状态恢复时，一条设备电源请求迟迟没有完成。'
  report.brief = {
    cause: report.summary, basis: 'automatic', subject: 'samplebus.sys', confidence: 'medium',
    reasons: [
      { text: '同一条电源请求在电源队列里仍处于等待状态。', evidenceIds: ['ev-001', 'ev-006'] },
      { text: '队列指向 SampleBus 设备栈，自动分析也指向该驱动。', evidenceIds: ['ev-005', 'ev-006'] }
    ],
    limit: '定位到了设备栈，尚不能区分是哪一层没有完成请求。',
    next: '固定外设和电源设置，在测试机上对比两个驱动版本的睡眠唤醒结果。'
  }
  report.rootCause.evidenceIds.sort()
  report.rootCause.explanation = '参数 4 对应的 IRP 仍挂在 SampleBus 设备栈上。需要核对每一层驱动的完成状态，才能确认谁还持有请求。'
  report.hypotheses = [{
    id: 'bus', title: '总线驱动未完成电源请求', status: 'candidate', confidence: 'medium',
    rationale: '自动分析指向 samplebus.sys，待处理列表中也有对应设备。', evidenceIds: ['ev-005', 'ev-006'], updatedAt: time(9)
  }, {
    id: 'timer', title: '内核定时器自身故障', status: 'rejected', confidence: 'medium',
    rationale: '堆栈显示看门狗报告超时，不能据此把定时器当作故障源。', evidenceIds: ['ev-004'], updatedAt: time(9)
  }]
  report.remediation = ['核对同一 IRP 上各层驱动的完成状态。', '固定外设和电源设置，对照不同驱动版本复测睡眠唤醒。']
  report.uncertainties = ['缺少 samplebus.sys 的私有符号，暂时无法定位到具体函数。']
  const events: AnalysisEvent[] = evidence.map((item, i) => ({
    id: 'step-' + i, sessionId: EXAMPLE_ID, type: 'command.output',
    timestamp: item.createdAt, phase: 'baseline', message: item.title, evidenceId: item.id
  }))
  events.push({ id: 'complete', sessionId: EXAMPLE_ID, type: 'report.ready', phase: 'report',
    message: '已加载合成示例，未读取真实转储', timestamp: time(9) })
  return {
    id: EXAMPLE_ID, createdAt: time(0), updatedAt: time(9), state: 'completed_local',
    dump, events, evidence, hypotheses: report.hypotheses, report
  }
}
