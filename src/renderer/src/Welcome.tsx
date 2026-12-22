import { ArrowUpRight, FolderOpen, HardDrive, LockKeyhole, Cloud, Database } from 'lucide-react'

export function Mark() {
  return <svg className="mark" viewBox="0 0 40 40" fill="none" aria-hidden="true">
    <rect width="40" height="40" rx="11" fill="#0b504b"/>
    <path d="m7 23 13 7 13-7v4l-13 7-13-7z" fill="#5fb2a0"/>
    <path d="m7 16 13 7 13-7v4l-13 7-13-7z" fill="#a3decc"/>
    <path d="m7 13 13-7 13 7-13 7z" fill="#f3fffb"/>
    <path d="m25 10 5-3 5 3-5 3z" fill="#f3ac59"/>
  </svg>
}

// 三层调试记录与一条穿过它们的地址线索。
function Sheets() {
  return <svg className="sheets" viewBox="0 0 440 340" fill="none" aria-hidden>
    <defs>
      <pattern id="grid" x="0" y="0" width="20" height="20" patternUnits="userSpaceOnUse">
        <path d="M20 0H0V20" stroke="#c6d8d1" strokeWidth=".75"/>
      </pattern>
      <radialGradient id="wash"><stop offset=".33" stopColor="white"/><stop offset="1" stopColor="white" stopOpacity="0"/></radialGradient>
      <mask id="fade"><rect width="440" height="340" fill="url(#wash)"/></mask>
      <linearGradient id="sheet" x1="0%" y1="100%" x2="95%" y2="0%">
        <stop stopColor="#c0e3d8"/><stop offset=".72" stopColor="#f3f9f4"/><stop offset="1" stopColor="#fff"/>
      </linearGradient>
      <linearGradient id="base" x1="0" y1="0" x2="1" y2="1">
        <stop stopColor="#198174"/><stop offset="1" stopColor="#083d3f"/>
      </linearGradient>
      <path id="plate" d="m0 0 144-76q8-4 16 0l144 76q8 5 0 10L160 86q-8 4-16 0L0 10q-8-5 0-10Z"/>
      <g id="field" fill="#2f8175">
        {Array.from({length: 11}, (_, i) => <rect key={i} x={i * 11} y={0} rx={1} width={8} height={8} opacity={(i * 3 % 7 + 2) / 10}/>)}
      </g>
    </defs>
    <rect width="440" height="340" fill="url(#grid)" mask="url(#fade)"/>
    <g transform="translate(67 106)" strokeLinejoin="round">
      <use href="#plate" y="130" fill="#c9ddd3" opacity=".45"/>
      <use href="#plate" y="113" fill="#123d3e" stroke="#0b4241"/>
      <use href="#plate" y="107" fill="url(#base)" stroke="#0b4241"/>
      <path d="M0 113l150 79 155-79" stroke="#53c9af" strokeWidth="1.4"/>
      <g stroke="#72a79b" strokeDasharray="3 4"><path d="M1 6v103M304 6v103M152 85v103"/></g>
      <use href="#plate" y="59" fill="#81b3a6" stroke="#408b7f"/>
      <use href="#plate" y="55" fill="#b6ded3" fillOpacity=".94" stroke="#33776f"/>
      <path d="m51 78 65 34m-42-36 87 46M99 74l85 44M188 105l56-30m-43 34 56-30" stroke="#539c8a" strokeWidth="2"/>
      <use href="#plate" y="6" fill="#abd4c9" stroke="#4c897c"/>
      <use href="#plate" fill="url(#sheet)" stroke="#3e877b" strokeWidth="1.5"/>
      <g transform="matrix(.9 .47 -.9 .47 141 -57)">
        <use href="#field"/><use href="#field" y="12"/><use href="#field" y="24"/>
        <path d="M0 49h55M0 57h48M0 65h73M0 73h62M0 81h19" stroke="#48857d" strokeWidth="3"/>
        <path d="M5 110h15l6-11 13 24 12-38 12 32 7-7h56" stroke="#16695d" strokeWidth="3.3"/>
        <rect x="91" y="52" width="38" height="38" rx="5" fill="#ffedd4" stroke="#c68536" strokeWidth="2"/>
        <rect x="100" y="61" width="20" height="20" rx="2" fill="#e09139"/>
      </g>
      <g stroke="#c57b24" strokeWidth="1.4"><path strokeDasharray="4 4" d="M176 10v119"/><path d="M176 9V-38l79-39h39"/></g>
      <circle cx="176" cy="10" r="4" fill="#b86614"/><circle cx="294" cy="-77" r="4" fill="#e09139"/>
      <path stroke="#467c76" d="M58 52 8 24h-37M-18-52h12m-6-6v12m322 158h12m-6-6v12M43 158h12m-6-6v12"/>
      <g fill="#246b61" fontFamily="Consolas, monospace" fontSize="13"><text x="-36" y="18">DMP</text><text x="254" y="-84">0x9F</text></g>
    </g>
  </svg>
}

export function Welcome({ open, example, disabled, online, ai, mode, symbols }: {
  open: () => void; example: () => void; disabled: boolean; online: boolean; ai:boolean; mode:()=>void; symbols:()=>void
}) {
  return <main className="welcome scroll">
    <div className="welcome-box">
      <div className="dropzone">
        <div className="welcome-copy">
          <div className="platform"><HardDrive/>Windows x64 内核转储</div>
          <h1>分析蓝屏原因</h1>
          <p>拖入 <code>.dmp</code>，自动定位故障并给出复测建议。<br/>也可拖入本工具导出的 HTML 报告，在本机重读。</p>
          <button className="primary" data-action="open-file" disabled={disabled} onClick={open}><FolderOpen/>{ai?'选择文件，开始 AI 诊断':'选择文件，在本机分析'}<kbd>Ctrl+O</kbd></button>
          <small><LockKeyhole/>{ai ? 'AI 将分析触发原因与复测方法，原始转储留在本机' : online ? '只联网匹配微软符号，AI 未开启' : '当前离线，AI 未开启，可在下方切换'}</small>
        </div>
        <Sheets/>
      </div>
      <div className="preferences">
        <div className="modes" role="group" aria-label="新文件的分析方式">
          <button aria-pressed={!ai} disabled={disabled} onClick={()=>ai && mode()} data-action="local-mode"><HardDrive/>仅本机</button>
          <button aria-pressed={ai} disabled={disabled} onClick={()=>!ai && mode()} data-action="joint-mode"><Cloud/>AI 联合诊断</button>
        </div>
        <button className="symbol-switch" onClick={symbols} aria-pressed={online} disabled={disabled} data-action="symbol-mode">
          <Database/>自动匹配符号 <span>{online?'微软 + 本机':'本机缓存'}</span>
        </button>
      </div>
      <button className="sample-link" onClick={example} data-action="welcome-demo">
        <code>0x9F</code><span><b>睡眠唤醒时，哪个请求卡住了？</b>
          <small>没有转储也能试用。查看判断依据和复测建议，全程离线。</small></span>
        <strong>打开示例<ArrowUpRight/></strong></button>
    </div>
  </main>
}
