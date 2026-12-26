/** 固定样式，HTML 内使用内容摘要放行。不得将案件字段插入样式表。 */
export const style = String.raw`
:root {
  color-scheme:light;--ink:#202539;--sub:#59627a;--line:#dce1eb;--soft:#f6f7fb;
  --accent:#5247be;--violet:#f0efff;--teal:#08745f;--mint:#e8f7f1;
  --amber:#8c5605;--honey:#fff5df;--red:#ab3844;--rose:#fff0f0;
}
*{box-sizing:border-box}
body{margin:0;background:#eef0f6;color:var(--ink);font:15px/1.7 "Segoe UI","Microsoft YaHei UI","PingFang SC",sans-serif;overflow-wrap:anywhere}
main{max-width:1100px;margin:36px auto;padding:42px 58px;background:#fff;box-shadow:0 4px 26px #2320430b}
header,.section-heading,.sample-head,.spread,footer{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 18px}
header{padding-bottom:20px;border-bottom:2px solid var(--ink)}
.brand{display:flex;align-items:center;gap:11px;font-weight:700;font-size:16px}
.mark{display:inline-block;height:20px;width:21px;border:5px solid var(--accent);border-width:0 6px;transform:skew(-18deg);position:relative}
.mark:after{content:"";position:absolute;inset:6px 2px -6px 2px;background:#8b86e1}
code,.mono,.ref,.index,.metrics b{font-family:Consolas,"SFMono-Regular",monospace;font-variant-numeric:tabular-nums}
h1,h2,h3,h4,p,dl,dd{margin:0}
h1{font-size:30px;line-height:1.35;letter-spacing:.02em;margin:26px 0 12px}
h2{font-size:21px;letter-spacing:.03em;line-height:1.45}
h3{font-size:17px;line-height:1.5}
h4{font-size:14px;margin:14px 0 5px}
h2,h3,h4,.section-heading,.sample-head{break-after:avoid}
small,.small,footer,nav{font-size:13px;color:var(--sub)}
.muted{color:var(--sub)}
nav{display:flex;gap:8px 22px;flex-wrap:wrap;margin-top:18px}
a{color:var(--accent);text-decoration:underline;text-decoration-thickness:1px;text-decoration-color:#c7c4ed;text-underline-offset:4px}
a:focus-visible{outline:2px solid var(--accent)}
a:hover{background:var(--violet)}
.metrics{display:grid;grid-template-columns:repeat(4,1fr);background:var(--soft);border-radius:8px;margin:20px 0;padding:15px 0}
.metrics div{padding:0 24px}
.metrics div+div{border-left:1px solid var(--line)}
.metrics dt{font-size:13px;color:var(--sub)}
.metrics b{font-size:25px;font-weight:600;line-height:1.25}
.callout{border-left:4px solid var(--accent);padding:13px 18px;background:var(--violet);margin-top:16px;break-inside:avoid}
.callout strong{font-size:18px}
.callout p{font-size:14px;margin-top:3px}
.warning{background:var(--honey);border-color:var(--amber);color:#704100}
section{margin-top:34px;scroll-margin-block:24px}
.section-heading{justify-content:flex-start;padding-bottom:10px;margin-bottom:12px;border-bottom:1px solid var(--line)}
.index{font-size:14px;font-weight:bold;color:var(--accent)}
.sample{margin-top:22px}
.sample+.sample{padding-top:24px;border-top:1px solid var(--line)}
.sample-head{margin-bottom:9px}
.sample-head h3{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.sample-head code{font-size:14px;font-weight:normal;color:var(--sub)}
.tag{display:inline-block;padding:1px 8px;border-radius:5px;font-size:12px;line-height:1.75;font-weight:600;background:var(--soft);color:var(--sub)}
.tag.ok{background:var(--mint);color:var(--teal)}
.tag.wait{background:var(--honey);color:var(--amber)}
.tag.bad{background:var(--rose);color:var(--red)}
.note{margin:5px 0;color:var(--amber)}
.next{display:flex;gap:12px;margin-top:10px;font-size:14px}
.next b{color:var(--accent);flex-shrink:0}
table{width:100%;border-collapse:collapse;font-size:14px;line-height:1.55;margin:10px 0}
th,td{vertical-align:top;padding:10px 12px;text-align:left;border-bottom:1px solid var(--line)}
th{background:var(--soft);color:var(--sub);font-size:13px;font-weight:600;white-space:nowrap}
td:first-child{font-weight:600}
#compare td:nth-child(-n+2){white-space:nowrap}
td:last-child{min-width:94px}
td small{display:block;margin-top:4px}
tr{break-inside:avoid;scroll-margin-block:4rem}
tr:target{outline:2px solid var(--accent);background:var(--violet)}
tr:target td{border-color:transparent}
.ref{display:inline-block;margin:1px 5px 1px 0;font-weight:500;font-size:13px}
.refs{margin:6px 0}
footer{border-top:2px solid var(--ink);margin-top:32px;padding-top:16px}
@media screen and (max-width:900px){
  main{margin:0;padding:28px}
  th,td{padding:8px 6px}
}
@media screen and (max-width:720px){
  body{font-size:14px}
  main{padding:22px 18px}
  h1{font-size:24px}
  h2{font-size:19px}
  .metrics{grid-template-columns:1fr 1fr;row-gap:14px}
  .metrics div{padding:0 15px}
  .metrics div:nth-child(3){border-left:0}
  .metrics b{font-size:21px}
  .sample-head h3{gap:6px 10px}
  .sample-head code{display:block;width:100%;font-size:12px}
  table,tbody,tr,td{display:block;width:100%}
  thead{position:absolute;clip-path:inset(100%);width:1px;height:1px;overflow:hidden}
  tr{padding:8px 0;border-bottom:1px solid var(--line)}
  td{display:grid;grid-template-columns:76px minmax(0,1fr);gap:5px;padding:4px 3px;border:0}
  td:before{content:attr(data-label);font-size:12px;color:var(--sub);font-weight:400}
  td small{margin-top:2px}
}
@page{size:A4;margin:15mm 13mm}
@media print{
  body,main{background:white;margin:0;padding:0;box-shadow:none;font-size:9.5pt}
  nav,footer a{display:none}
  h1{font-size:18pt;margin:14px 0 6px}
  h2{font-size:13pt}
  h3,.callout strong{font-size:11pt}
  section{margin-top:18px}
  .sample{margin-top:12px}
  .sample+.sample{padding-top:14px}
  .section-heading{margin-bottom:6px;padding-bottom:6px}
  .metrics{margin:10px 0;padding:8px 0}
  .metrics b{font-size:14pt}
  .metrics div{padding:0 12px}
  .callout{padding:7px 10px}
  .brand,.sample-head code,.next,.callout p{font-size:9.5pt}
  table,th,td,.tag,.small,small,.ref,.metrics dt,footer{font-size:8.5pt}
  th,td{padding:5px}
  td:last-child{min-width:58px}
  thead{display:table-header-group}
  p{orphans:2;widows:2}
  .tag,.metrics,.callout,th,.mark{-webkit-print-color-adjust:exact;print-color-adjust:exact}
  a{color:var(--ink);text-decoration:none}
}
`
