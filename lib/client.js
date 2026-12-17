/**
 * dsh-compact-codex 的浏览器半侧。
 *
 * 三件事：
 *   1. 把交接消息渲染成方向 C「脉冲电台 PRISM FM」的卡片（conversation.chat.node）；
 *   2. 把本插件注入的上下文提示（source.kind=compact-codex）渲染成同系列信号卡；
 *      其他来源的上下文注入不匹配，仍走官方样式；
 *   3. 在插件入口（plugins.bundle.config，key=dsh-compact-codex）渲染图形配置页，
 *      经官方 configForms 读写根行 compact-codex-client-anchor 的 volatile 字段。
 *
 * 约束沿用旧版：除 React 外不 require 任何 dsh-client-* 包；factory 内不产生副作用，
 * 样式注入放在 apply 内由 ctx.effect 管理。产物是惰性 CJS factory。
 */

window.__ModuleLoader__.load({
	id: 'dsh-compact-codex',
	factory(require) {
		var module = { exports: {} }
		var exports = module.exports
		Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

		const React = require('react')
		const h = React.createElement
		const useState = React.useState
		const useEffect = React.useEffect
		const useRef = React.useRef

		/** 交接消息的识别标记：基类 frameSummary 把摘要包成 <compacted-summary>。 */
		const HANDOFF_MARK = /<compacted-summary>/
		const SUMMARY_OPEN = '<compacted-summary>'
		const SUMMARY_CLOSE = '</compacted-summary>'
		/** renderer key：既是事件定义的 kind，也是 slot 注册的 key。 */
		const NODE_KIND = 'compact-codex-handoff'
		/** 插件入口配置面板在 plugins.bundle.config 的 key（npm 包名）。 */
		const BUNDLE_KEY = 'dsh-compact-codex'
		/** 持有 volatile 字段的根行 id（bundle patch 的宿主层 insert）。 */
		const ANCHOR_ENTRY_ID = 'compact-codex-client-anchor'

		const CSS = [
			/* ================= 交接卡 · 脉冲电台 PRISM FM ================= */
			'.ccc_root{--ccc-bg:#050506;--ccc-ink:#f4f4ef;--ccc-dim:#9a9aa4;--ccc-acid:#e8ff3a;--ccc-cyan:#00f0ff;--ccc-pink:#ff3b9a;--ccc-line:rgba(244,244,239,.16);--ccc-mono:"Cascadia Code",Consolas,monospace;--ccc-disp:"Bahnschrift","Microsoft YaHei UI",sans-serif;--ccc-heavy:Impact,"Haettenschweiler","Microsoft YaHei UI",sans-serif;margin:10px 0;font-family:var(--ccc-disp);color:var(--ccc-ink);position:relative;isolation:isolate}',
			'.ccc_root *,.ccc_root *:before,.ccc_root *:after{box-sizing:border-box}',
			'.ccc_air{appearance:none;display:flex;align-items:center;gap:14px;width:100%;border:2px solid var(--ccc-ink);background:#050506;color:var(--ccc-ink);padding:0 0 0 16px;min-height:60px;cursor:pointer;text-align:left;position:relative;overflow:hidden;border-radius:0}',
			'.ccc_air:after{content:"";position:absolute;left:0;right:0;bottom:0;height:3px;background:linear-gradient(90deg,var(--ccc-cyan),var(--ccc-pink) 45%,var(--ccc-acid));pointer-events:none}',
			'.ccc_air:hover{background:#0b0b0f}',
			'.ccc_freq{font:700 12px/1.25 var(--ccc-mono);letter-spacing:.06em;color:var(--ccc-acid);flex:none;border-right:1px solid var(--ccc-line);padding-right:14px;white-space:nowrap}',
			'.ccc_freq b{display:block;font:900 22px/1 var(--ccc-disp);color:var(--ccc-ink);letter-spacing:-.01em;margin-bottom:3px}',
			'.ccc_ttl{font:900 20px/1 var(--ccc-heavy);letter-spacing:.01em;transform:skewX(-8deg);flex:none;white-space:nowrap}',
			'.ccc_ttl em{font-style:normal;color:var(--ccc-acid)}',
			'.ccc_reasonTag{flex:none;font:800 11px/1 var(--ccc-mono);letter-spacing:.08em;padding:4px 8px;border:1px solid var(--ccc-cyan);color:var(--ccc-cyan);background:rgba(0,240,255,.08);white-space:nowrap}',
			'.ccc_req{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:14px;color:#d9d9de}',
			'.ccc_req code{font:800 12px/1 var(--ccc-mono);color:#000;background:var(--ccc-pink);padding:4px 7px;margin-right:7px;display:inline-block;transform:rotate(-2deg)}',
			'.ccc_tap{flex:none;align-self:stretch;display:flex;align-items:center;padding:0 16px;background:var(--ccc-acid);color:#000;font:900 12px/1 var(--ccc-disp);letter-spacing:.1em;white-space:nowrap}',
			'.ccc_deck{position:relative;margin-top:16px;padding:20px 20px 16px;border:2px solid var(--ccc-ink);background:radial-gradient(120% 90% at 85% -10%,rgba(0,240,255,.16),transparent 55%),radial-gradient(90% 80% at 0 110%,rgba(255,59,154,.18),transparent 55%),#08080a;overflow:hidden;box-shadow:8px 8px 0 rgba(255,59,154,.35)}',
			'.ccc_deck:before{content:"";position:absolute;inset:0;pointer-events:none;z-index:2;background:repeating-linear-gradient(0deg,rgba(255,255,255,.035) 0 1px,transparent 1px 3px);mix-blend-mode:screen}',
			'.ccc_deck>*{position:relative;z-index:1}',
			'.ccc_bigword{position:absolute!important;z-index:0!important;right:-14px;top:-20px;font:900 130px/1 var(--ccc-heavy);letter-spacing:-.02em;color:transparent;-webkit-text-stroke:1.5px rgba(244,244,239,.14);pointer-events:none;user-select:none}',
			'.ccc_meta{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;font:600 11px/1.4 var(--ccc-mono);letter-spacing:.12em;color:var(--ccc-dim)}',
			'.ccc_meta b{color:var(--ccc-cyan);font-weight:800}.ccc_meta em{color:var(--ccc-acid);font-style:normal}',
			'.ccc_liveDot{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--ccc-pink);box-shadow:0 0 10px var(--ccc-pink);margin-right:6px;animation:cccPulse 1.4s steps(2,start) infinite}',
			'.ccc_heroSticker{position:relative;display:inline-block;margin:16px 0 20px;background:var(--ccc-acid);color:#000;padding:13px 22px 15px 18px;transform:rotate(-1.2deg);box-shadow:7px 7px 0 var(--ccc-pink);max-width:94%}',
			'.ccc_heroK{display:block;font:800 11px/1.3 var(--ccc-mono);letter-spacing:.12em;margin-bottom:7px;color:#000}',
			'.ccc_heroK b{background:#000;color:var(--ccc-acid);padding:3px 7px;margin-right:7px;display:inline-block}',
			'.ccc_heroText{margin:0;font:900 38px/1.18 var(--ccc-disp),"Microsoft YaHei UI",sans-serif;letter-spacing:.01em;word-break:break-word;color:#000}',
			'.ccc_collage{display:grid;grid-template-columns:minmax(0,1.45fr) minmax(0,1fr);gap:14px;position:relative;margin-top:14px;align-items:start}',
			'.ccc_tile{border:1.5px solid var(--ccc-ink);background:#0d0d11;padding:14px 16px;min-width:0;border-radius:0}',
			'.ccc_tile h4{flex:none;margin:0 0 10px;display:flex;align-items:center;justify-content:space-between;gap:10px;font:800 12px/1.2 var(--ccc-mono);letter-spacing:.12em;color:var(--ccc-cyan)}',
			'.ccc_tile h4 em{font-style:normal;color:var(--ccc-pink)}',
			'.ccc_tilePink{contain:size;display:flex;flex-direction:column;min-height:0;background:linear-gradient(140deg,#1a0c16,#0d0d11);border-color:var(--ccc-pink);box-shadow:5px 5px 0 rgba(255,59,154,.28)}',
			'.ccc_collage.ccc_pair{align-items:stretch}',
			'.ccc_replyText p{margin:0 0 7px;color:#c9c9d2;font-size:14px;line-height:1.75;word-break:break-word}',
			'.ccc_replyText p:last-child{margin-bottom:0}',
			'.ccc_replyText strong{color:#f4f4ef}',
			'.ccc_deck code,.ccc_deck .ccc_code{font-family:var(--ccc-mono);font-size:.92em;color:var(--ccc-acid);background:rgba(232,255,58,.08);padding:1px 4px}',
			'.ccc_more{appearance:none;margin-top:10px;border:0;background:none;color:var(--ccc-acid);font:800 12px/1 var(--ccc-mono);letter-spacing:.06em;padding:0;cursor:pointer}',
			'.ccc_more:hover{color:var(--ccc-cyan)}',
			'.ccc_muted{color:var(--ccc-dim);font-size:13px;margin:0}',
			'.ccc_ledger{font-size:13px;line-height:1.7;color:#ecd8e4;word-break:break-word}',
			'.ccc_tilePink .ccc_ledger{flex:1 1 auto;min-height:0;overflow-y:auto;padding-right:8px;overscroll-behavior:contain}',
			'.ccc_tilePink .ccc_ledger::-webkit-scrollbar{width:9px}',
			'.ccc_tilePink .ccc_ledger::-webkit-scrollbar-track{background:rgba(244,244,239,.05);border-left:1px solid rgba(244,244,239,.12)}',
			'.ccc_tilePink .ccc_ledger::-webkit-scrollbar-thumb{background:linear-gradient(180deg,var(--ccc-cyan),var(--ccc-pink) 55%,var(--ccc-acid));border:2px solid #0d0d11;border-radius:0}',
			'.ccc_tilePink .ccc_ledger::-webkit-scrollbar-thumb:hover{background:var(--ccc-acid)}',
			'.ccc_tilePink .ccc_ledger::-webkit-scrollbar-corner{background:#0d0d11}',
			'.ccc_ledgerLine{padding:2px 0}',
			'.ccc_ledgerLine strong{color:#fff}',
			'.ccc_ledgerActive{color:#fff}',
			'.ccc_ledgerActive:before{content:"";display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--ccc-acid);box-shadow:0 0 10px var(--ccc-acid);margin-right:7px;vertical-align:middle;animation:cccPulse 1.4s steps(2,start) infinite}',
			'.ccc_acts{list-style:none;margin:0;padding:0}',
			'.ccc_acts li{display:flex;gap:9px;align-items:baseline;padding:7px 0;border-bottom:1px solid rgba(244,244,239,.1);font-size:13px;color:#c6c6cf;min-width:0}',
			'.ccc_acts li:last-child{border-bottom:0}',
			'.ccc_acts code{font:800 12px/1 var(--ccc-mono);color:var(--ccc-pink);flex:none;background:none;padding:0}',
			'.ccc_acts b{font:800 12px/1.3 var(--ccc-mono);color:var(--ccc-acid);flex:none}',
			'.ccc_actErr{font-style:normal;flex:none;font:800 10px/1 var(--ccc-mono);padding:2px 5px;background:var(--ccc-pink);color:#000;letter-spacing:.04em}',
			'.ccc_acts li>span{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
			'.ccc_chips{display:flex;flex-wrap:wrap;gap:6px}',
			'.ccc_chips span{font:12px/1.3 var(--ccc-mono);color:var(--ccc-ink);border:1px solid var(--ccc-line);padding:4px 8px;border-radius:999px;word-break:break-all}',
			'.ccc_chips span:nth-child(odd){border-color:rgba(0,240,255,.5);color:var(--ccc-cyan)}',
			'.ccc_chips span:nth-child(even){border-color:rgba(232,255,58,.5);color:var(--ccc-acid)}',
			'.ccc_foldItem{border:1px solid var(--ccc-line);margin-top:7px;background:rgba(8,8,10,.5)}',
			'.ccc_foldItem summary{display:flex;justify-content:space-between;align-items:center;gap:8px;list-style:none;cursor:pointer;padding:8px 10px;font-size:13px;color:#d0d0d8}',
			'.ccc_foldItem summary::-webkit-details-marker{display:none}',
			'.ccc_foldItem summary:after{content:"+";color:var(--ccc-pink);font:800 14px/1 var(--ccc-mono);flex:none}',
			'.ccc_foldItem[open] summary:after{content:"−"}',
			'.ccc_foldItem summary:hover{color:#fff}',
			'.ccc_foldBody{padding:4px 10px 10px;border-top:1px dashed var(--ccc-line);font-size:13px;line-height:1.7;color:#c6c6cf;word-break:break-word}',
			'.ccc_foldBody .ccc_p{margin:3px 0}',
			'.ccc_foot{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-top:16px;padding-top:10px;border-top:2px solid var(--ccc-ink);font:600 11px/1.5 var(--ccc-mono);letter-spacing:.08em;color:var(--ccc-dim)}',
			'.ccc_foot b{color:var(--ccc-acid);font-weight:800}',
			'.ccc_copy{appearance:none;border:0;background:none;padding:0;cursor:pointer;color:var(--ccc-acid);font:800 11px/1.5 var(--ccc-mono);letter-spacing:.08em}',
			'.ccc_copy:hover{color:var(--ccc-cyan)}',
			'.ccc_generic p{margin:0 0 7px;color:#c9c9d2;font-size:14px;line-height:1.75}',
			'.ccc_generic strong{color:#f4f4ef}',
			/* ================= 压缩提示卡 · 仅本插件注入（source.kind=compact-codex） ================= */
			'.ccr_root{--ccr-ink:#f4f4ef;--ccr-dim:#9a9aa4;--ccr-acid:#e8ff3a;--ccr-cyan:#00f0ff;--ccr-pink:#ff3b9a;--ccr-line:rgba(244,244,239,.16);--ccr-mono:"Cascadia Code",Consolas,monospace;--ccr-disp:"Bahnschrift","Microsoft YaHei UI",sans-serif;margin:10px 0;font-family:var(--ccr-disp);color:var(--ccr-ink);position:relative;isolation:isolate}',
			'.ccr_root *,.ccr_root *:before,.ccr_root *:after{box-sizing:border-box}',
			'.ccr_air{appearance:none;display:flex;align-items:center;gap:14px;width:100%;border:2px solid var(--ccr-ink);background:#050506;color:var(--ccr-ink);padding:0 0 0 16px;min-height:54px;cursor:pointer;text-align:left;position:relative;overflow:hidden;border-radius:0}',
			'.ccr_air:after{content:"";position:absolute;left:0;right:0;bottom:0;height:3px;background:linear-gradient(90deg,var(--ccr-cyan),var(--ccr-pink) 45%,var(--ccr-acid));pointer-events:none}',
			'.ccr_air:hover{background:#0b0b0f}',
			'.ccr_kick{font:800 11px/1.25 var(--ccr-mono);letter-spacing:.08em;color:var(--ccr-acid);flex:none;border-right:1px solid var(--ccr-line);padding-right:14px;white-space:nowrap}',
			'.ccr_kick b{display:block;font:900 15px/1 var(--ccr-disp);color:var(--ccr-ink);letter-spacing:.01em;margin-bottom:5px}',
			'.ccr_ttl{flex:none;background:var(--ccr-acid);color:#000;font:900 13px/1 var(--ccr-disp);letter-spacing:.06em;padding:7px 10px;transform:skewX(-6deg);white-space:nowrap}',
			'.ccr_sum{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:13px;color:#d9d9de}',
			'.ccr_tap{flex:none;align-self:stretch;display:flex;align-items:center;padding:0 14px;background:var(--ccr-acid);color:#000;font:900 12px/1 var(--ccr-disp);letter-spacing:.08em;white-space:nowrap}',
			'.ccr_deck{position:relative;margin-top:14px;padding:16px 18px 16px;border:2px solid var(--ccr-ink);background:radial-gradient(110% 90% at 92% -10%,rgba(0,240,255,.14),transparent 55%),radial-gradient(90% 80% at 0 110%,rgba(255,59,154,.16),transparent 55%),#08080a;overflow:hidden;box-shadow:6px 6px 0 rgba(0,240,255,.25)}',
			'.ccr_title{margin:0 0 10px;font:900 24px/1.2 var(--ccr-disp),"Microsoft YaHei UI",sans-serif;color:var(--ccr-ink);letter-spacing:.01em}',
			'.ccr_prompt p{margin:0 0 9px;font-size:14px;line-height:1.8;color:#e6e6ec;word-break:break-word}',
			'.ccr_prompt p:last-child{margin-bottom:0}',
			'.ccr_prompt strong{color:#fff}',
			'.ccr_prompt code{font-family:var(--ccr-mono);font-size:.92em;color:var(--ccr-acid);background:rgba(232,255,58,.08);padding:1px 4px}',
			'.ccr_src{margin:12px 0 0;padding-top:9px;border-top:1px dashed var(--ccr-line);font:600 11px/1.5 var(--ccr-mono);letter-spacing:.04em;color:var(--ccr-dim)}',
			'@media (max-width:820px){.ccr_kick{display:none}.ccr_ttl{font-size:12px}.ccr_title{font-size:21px}.ccr_deck{padding:14px 12px 12px}}',
			/* 精准去重：仅当本插件交接卡（.ccc_root）真实渲染时，收起紧邻其后的那一条重复官方 marker 行；进行中/失败/手动 /compact 与无交接卡时的官方压缩行完全保留。 */
			'*:has(> .ccc_root) + *:has([class*="compactionRow"] [data-compaction-seq]),*:has(> * > .ccc_root) + *:has([class*="compactionRow"] [data-compaction-seq]),*:has(> * > * > .ccc_root) + *:has([class*="compactionRow"] [data-compaction-seq]){display:none!important}',
			'.ccx_faderRow{display:flex;align-items:center;gap:8px}',
			'.ccx_faderRow input[type=range]{flex:1 1 auto;min-width:0}',
			'.ccx_numIn{width:88px;flex:none;background:#09090d;color:var(--ccx-acid);border:1px solid var(--ccx-line);padding:3px 6px;font:700 11px/1.3 var(--ccx-mono);text-align:right;border-radius:0}',
			'.ccx_numIn:focus{outline:1px solid var(--ccx-cyan);border-color:var(--ccx-cyan)}',
			'.ccx_numIn.ccx_numErr{border-color:var(--ccx-pink);color:var(--ccx-pink)}',
			'.ccx_numIn:disabled{opacity:.45;cursor:not-allowed}',
			'.ccx_fieldErr{margin-top:4px;font:600 11px/1.45 var(--ccx-mono);color:var(--ccx-pink)}',
			/* ================= 插件入口 · 配置面板 CTRL DECK ================= */
			'.ccx{--ccx-bg:#050506;--ccx-ink:#f4f4ef;--ccx-dim:#9a9aa4;--ccx-acid:#e8ff3a;--ccx-cyan:#00f0ff;--ccx-pink:#ff3b9a;--ccx-line:rgba(244,244,239,.16);--ccx-mono:"Cascadia Code",Consolas,monospace;--ccx-disp:"Bahnschrift","Microsoft YaHei UI",sans-serif;background:#050506;color:var(--ccx-ink);padding:20px 22px 18px;margin:16px 0;border:1.5px solid rgba(244,244,239,.22);font-family:var(--ccx-disp);position:relative;overflow:hidden}',
			'.ccx *{box-sizing:border-box;font-family:inherit}',
			'.ccx_head{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;padding-bottom:14px;border-bottom:2px solid var(--ccx-ink);position:relative;flex-wrap:wrap}',
			'.ccx_h1{margin:0;font:900 34px/1 var(--ccx-disp);letter-spacing:.005em;text-transform:uppercase;transform:skewX(-4deg);background:linear-gradient(92deg,var(--ccx-cyan),var(--ccx-pink) 48%,var(--ccx-acid));-webkit-background-clip:text;background-clip:text;color:transparent;display:inline-block}',
			'.ccx_sub{margin:7px 0 0;font:600 12px/1.5 var(--ccx-mono);color:var(--ccx-dim);letter-spacing:.03em}',
			'.ccx_status{flex:none;background:var(--ccx-pink);color:#000;font:900 12px/1 var(--ccx-disp);letter-spacing:.08em;padding:7px 12px;transform:rotate(1.5deg);white-space:nowrap}',
			'.ccx_status.ccx_stOk{background:var(--ccx-acid)}',
			'.ccx_status.ccx_stOff{background:var(--ccx-dim)}',
			'.ccx_presets{display:flex;align-items:center;gap:7px;flex-wrap:wrap;padding:13px 0;border-bottom:1px solid var(--ccx-line)}',
			'.ccx_presets .ccx_lbl{font:800 11px/1 var(--ccx-mono);letter-spacing:.14em;color:var(--ccx-dim);margin-right:4px}',
			'.ccx_chip{font:800 12px/1 var(--ccx-mono);border:1.5px solid var(--ccx-ink);padding:7px 11px;color:var(--ccx-ink);letter-spacing:.03em}',
			'.ccx_chip.ccx_on{background:var(--ccx-acid);color:#000;border-color:var(--ccx-acid);box-shadow:3px 3px 0 var(--ccx-pink)}',
			'.ccx_chip.ccx_chipOff{border-style:dashed;border-color:var(--ccx-line);color:var(--ccx-dim)}',
			'.ccx_presets .ccx_noteInline{margin-left:auto;font:600 11px/1.5 var(--ccx-mono);color:var(--ccx-dim);letter-spacing:.03em}',
			'.ccx_readouts{display:grid;grid-template-columns:repeat(4,1fr);border-bottom:2px solid var(--ccx-ink)}',
			'.ccx_ro{padding:16px 16px 14px;border-right:1px solid var(--ccx-line);position:relative;min-width:0}',
			'.ccx_ro:last-child{border-right:0}',
			'.ccx_ro label{display:block;font:800 11px/1.3 var(--ccx-mono);letter-spacing:.14em;color:var(--ccx-dim)}',
			'.ccx_ro strong{display:block;font:900 38px/1 var(--ccx-disp);letter-spacing:-.02em;margin:9px 0 5px;color:var(--ccx-ink);white-space:nowrap}',
			'.ccx_ro strong small{font:800 12px/1 var(--ccx-mono);color:var(--ccx-acid);letter-spacing:.03em;margin-left:5px}',
			'.ccx_ro p{margin:0;font:600 12px/1.55 var(--ccx-disp);color:var(--ccx-dim)}',
			'.ccx_glow{position:absolute;right:13px;top:15px;width:8px;height:8px;border-radius:50%;background:var(--ccx-cyan);box-shadow:0 0 13px var(--ccx-cyan)}',
			'.ccx_ro:nth-child(2) .ccx_glow{background:var(--ccx-pink);box-shadow:0 0 13px var(--ccx-pink)}',
			'.ccx_ro:nth-child(3) .ccx_glow{background:var(--ccx-acid);box-shadow:0 0 13px var(--ccx-acid)}',
			'.ccx_ro:nth-child(4) .ccx_glow{background:var(--ccx-ink);box-shadow:0 0 13px rgba(244,244,239,.85)}',
			'.ccx_console{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:14px}',
			'.ccx_modWide{grid-column:1 / -1}',
			'.ccx_mod{border:1.5px solid var(--ccx-ink);background:#0a0a0e;padding:14px 16px;min-width:0;position:relative}',
			'.ccx_modTop{display:flex;align-items:center;justify-content:space-between;gap:12px}',
			'.ccx_mname{font:800 11px/1.3 var(--ccx-mono);letter-spacing:.12em;color:var(--ccx-cyan);min-width:0}',
			'.ccx_mname b{color:var(--ccx-ink);font:700 15px/1.3 var(--ccx-disp);letter-spacing:.01em;display:block;margin-bottom:4px}',
			'.ccx_mod p{font-size:12.5px;line-height:1.7;color:var(--ccx-dim);margin:7px 0 0;font-family:var(--ccx-disp)}',
			'.ccx_switch{appearance:none;flex:none;border:1.5px solid var(--ccx-ink);background:#111;color:var(--ccx-dim);font:900 12px/1 var(--ccx-disp);letter-spacing:.08em;padding:9px 11px;cursor:pointer;min-width:86px;border-radius:0}',
			'.ccx_switch.ccx_on{background:var(--ccx-acid);color:#000;border-color:var(--ccx-acid);box-shadow:4px 4px 0 var(--ccx-pink)}',
			'.ccx_switch:disabled{opacity:.45;cursor:not-allowed;box-shadow:none}',
			'.ccx_fader{margin-top:10px}',
			'.ccx_lab{display:flex;justify-content:space-between;align-items:baseline;gap:10px;font:800 11px/1.3 var(--ccx-mono);letter-spacing:.1em;color:var(--ccx-dim)}',
			'.ccx_out{font:900 18px/1 var(--ccx-disp);color:var(--ccx-acid);letter-spacing:.01em;white-space:nowrap}',
			'.ccx input[type=range]{-webkit-appearance:none;appearance:none;display:block;width:100%;height:5px;background:linear-gradient(90deg,var(--ccx-cyan),var(--ccx-pink) 60%,var(--ccx-acid));outline:none;margin:11px 0 5px;border-radius:0;padding:0;cursor:pointer}',
			'.ccx input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:18px;height:24px;background:var(--ccx-ink);border:2px solid #000;box-shadow:3px 3px 0 var(--ccx-cyan);cursor:pointer;border-radius:0}',
			'.ccx input[type=range]::-moz-range-thumb{width:16px;height:22px;background:var(--ccx-ink);border:2px solid #000;box-shadow:3px 3px 0 var(--ccx-cyan);cursor:pointer;border-radius:0}',
			'.ccx input[type=range]:disabled{opacity:.45;cursor:not-allowed}',
			'.ccx_ticks{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}',
			'.ccx_tick{appearance:none;border:1px solid var(--ccx-line);background:none;color:var(--ccx-dim);font:600 12px/1 var(--ccx-mono);padding:5px 8px;cursor:pointer;border-radius:0}',
			'.ccx_tick.ccx_on{background:var(--ccx-acid);color:#000;border-color:var(--ccx-acid);font-weight:800}',
			'.ccx_tick:disabled{opacity:.45;cursor:not-allowed}',
			'.ccx_modWarn{border-color:var(--ccx-pink);background:linear-gradient(120deg,#1a0c16,#0a0a0e)}',
			'.ccx_modWarn .ccx_mname{color:var(--ccx-pink)}',
			'.ccx_mini{display:flex;flex-wrap:wrap;gap:7px;margin-top:11px}',
			'.ccx_mini div{border:1px solid var(--ccx-line);padding:6px 9px;font:600 12px/1.45 var(--ccx-mono);color:#c9c9d2}',
			'.ccx_mini b{color:var(--ccx-acid);margin-right:4px}',
			'.ccx_details{margin-top:10px;border-top:1px dashed var(--ccx-line);padding-top:10px}',
			'.ccx_details summary{cursor:pointer;list-style:none;color:var(--ccx-cyan);font:700 13px/1.5 var(--ccx-disp);letter-spacing:.02em}',
			'.ccx_details summary::-webkit-details-marker{display:none}',
			'.ccx_details summary:before{content:"▸ ";font-family:var(--ccx-mono)}',
			'.ccx_details[open] summary:before{content:"▾ "}',
			'.ccx_detailsBody{margin-top:8px;display:grid;gap:2px}',
			'.ccx_subGroup{font:800 11px/1.3 var(--ccx-mono);letter-spacing:.14em;color:var(--ccx-pink);margin:6px 0 2px;padding-top:10px;border-top:1px dashed var(--ccx-line)}',
			'.ccx_subGroup:first-child{border-top:0;padding-top:2px;margin-top:0}',
			'.ccx_miniField{padding:8px 0;border-bottom:1px solid rgba(244,244,239,.07)}',
			'.ccx_miniField:last-child{border-bottom:0}',
			'.ccx_rowline{display:flex;justify-content:space-between;align-items:center;gap:12px;font-size:13px;color:var(--ccx-ink);padding:2px 0}',
			'.ccx_rowline small{font:600 11px/1.5 var(--ccx-mono);color:var(--ccx-dim);display:block;margin-top:2px}',
			'.ccx_resetOne{appearance:none;border:0;background:none;color:var(--ccx-cyan);font:600 11px/1.4 var(--ccx-mono);padding:0;margin-left:8px;cursor:pointer;text-decoration:underline}',
			'.ccx_overTag{display:inline-block;font:800 11px/1 var(--ccx-mono);color:var(--ccx-acid);border:1px solid rgba(232,255,58,.5);padding:2px 5px;margin-left:6px;vertical-align:middle}',
			'.ccx_save{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:14px}',
			'.ccx_save .ccx_state{margin-right:auto;font:800 12px/1.5 var(--ccx-mono);color:var(--ccx-acid);letter-spacing:.03em}',
			'.ccx_btn{appearance:none;border:1.5px solid var(--ccx-ink);background:none;color:var(--ccx-ink);font:900 13px/1 var(--ccx-disp);letter-spacing:.07em;padding:12px 18px;cursor:pointer;transform:skewX(-5deg);border-radius:0}',
			'.ccx_btn.ccx_solid{background:var(--ccx-acid);color:#000;border-color:var(--ccx-acid);box-shadow:5px 5px 0 var(--ccx-pink)}',
			'.ccx_btn:disabled{opacity:.4;cursor:not-allowed;box-shadow:none}',
			'.ccx_prompt{margin-top:12px;border-top:1px dashed var(--ccx-line);padding-top:12px}',
			'.ccx_prompt .ccx_lab{letter-spacing:.04em}',
			'.ccx_prompt .ccx_lab label{color:var(--ccx-ink);font-size:12px}',
			'.ccx_promptBox{display:block;width:100%;margin:9px 0 0;min-height:150px;resize:vertical;background:#0d0d11;color:var(--ccx-ink);border:1.5px solid var(--ccx-line);padding:10px 12px;font:600 13px/1.75 var(--ccx-disp);outline:none;border-radius:0}',
			'.ccx_promptBox:focus{border-color:var(--ccx-acid);box-shadow:3px 3px 0 rgba(232,255,58,.35)}',
			'.ccx_promptBox:disabled{opacity:.55;cursor:not-allowed}',
			'.ccx_toast{margin-top:10px;padding:8px 10px;border:1px solid var(--ccx-cyan);color:var(--ccx-cyan);background:rgba(0,240,255,.06);font:600 12px/1.6 var(--ccx-mono)}',
			'.ccx_toast.ccx_err{border-color:var(--ccx-pink);color:#ffd0e5;background:rgba(255,59,154,.08)}',
			'.ccx_toast.ccx_ok{border-color:var(--ccx-acid);color:var(--ccx-acid);background:rgba(232,255,58,.06)}',
			'.ccx_unavail{margin-top:12px;padding:12px 14px;border:1px dashed var(--ccx-pink);color:#ffd0e5;font:600 12.5px/1.7 var(--ccx-disp);background:rgba(255,59,154,.06)}',
			'.ccx_note{margin-top:12px;font:600 11px/1.7 var(--ccx-mono);color:var(--ccx-dim);letter-spacing:.02em}',
			'.ccx_time{margin-top:14px;border:1.5px solid var(--ccx-ink);background:#08080c;padding:12px 14px 12px;position:relative;overflow:hidden}',
			'.ccx_time:before{content:"";position:absolute;left:0;right:0;top:0;height:2px;background:linear-gradient(90deg,var(--ccx-cyan),var(--ccx-pink) 50%,var(--ccx-acid));pointer-events:none}',
			'.ccx_timeHead{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:10px}',
			'.ccx_timeTitle{font:800 12px/1.3 var(--ccx-mono);letter-spacing:.1em;color:var(--ccx-acid)}',
			'.ccx_timeHint{font:600 11px/1.5 var(--ccx-mono);color:var(--ccx-dim)}',
			'.ccx_tlScroll{overflow-x:auto;padding-bottom:2px}',
			'.ccx_tl{position:relative;display:flex;align-items:stretch;height:320px;min-width:900px}',
			'.ccx_tlRail{position:absolute;left:8.333%;right:8.333%;top:50%;height:2px;transform:translateY(-50%);background:linear-gradient(90deg,var(--ccx-cyan),var(--ccx-pink) 55%,var(--ccx-acid));pointer-events:none}',
			'.ccx_tlStop{appearance:none;position:relative;flex:1 1 0;min-width:0;height:100%;padding:0;margin:0;border:0;background:none;color:var(--ccx-ink);font-family:var(--ccx-disp);cursor:pointer;text-align:center}',
			'.ccx_tlBuoy{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:2;display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;border-radius:50%;background:#0b0b0f;border:2px solid var(--ccx-cyan);color:var(--ccx-ink);font:900 10.5px/1 var(--ccx-mono);letter-spacing:0;box-shadow:0 0 0 3px #08080c}',
			'.ccx_tlBuoyRemind{border-color:var(--ccx-acid);background:var(--ccx-acid);color:#000;box-shadow:0 0 0 3px #08080c,0 0 0 6px rgba(232,255,58,.14)}',
			'.ccx_tlStop:hover .ccx_tlBuoy{border-color:var(--ccx-acid);background:#18181e;color:var(--ccx-ink)}',
			'.ccx_tlStop:hover .ccx_tlBuoyRemind{background:var(--ccx-acid);color:#000}',
			'.ccx_tlStop:focus-visible{outline:none}',
			'.ccx_tlStop:focus-visible .ccx_tlBuoy{outline:2px solid var(--ccx-cyan);outline-offset:2px}',
			'.ccx_tlLabel{position:absolute;left:4px;right:4px;display:flex;flex-direction:column;align-items:center;gap:3px;text-align:center}',
			'.ccx_tlUp{top:0;height:calc(50% - 20px);justify-content:flex-end}',
			'.ccx_tlDown{top:calc(50% + 20px);bottom:0;justify-content:flex-start}',
			'.ccx_tlMeta{display:inline-flex;align-items:center;justify-content:center;gap:5px;flex-wrap:wrap}',
			'.ccx_who{font-style:normal;font:800 10px/1 var(--ccx-mono);letter-spacing:.03em;padding:3px 6px;border:1px solid;white-space:nowrap}',
			'.ccx_who_remind{color:#000;background:var(--ccx-acid);border-color:var(--ccx-acid)}',
			'.ccx_who_exec{color:var(--ccx-cyan);border-color:rgba(0,240,255,.55)}',
			'.ccx_who_model{color:var(--ccx-pink);border-color:rgba(255,59,154,.55)}',
			'.ccx_who_code{color:var(--ccx-dim);border-color:var(--ccx-line)}',
			'.ccx_tlLabel>b{font:800 14px/1.3 var(--ccx-disp);color:var(--ccx-ink)}',
			'.ccx_tlLabel>b em{font-style:normal;font:800 9.5px/1 var(--ccx-mono);letter-spacing:.06em;color:var(--ccx-dim);margin-left:6px;white-space:nowrap}',
			'.ccx_tlNote{font:600 11px/1.6 var(--ccx-disp);color:var(--ccx-dim)}',
			'.ccx_point{font-style:normal;display:inline-flex;align-items:center;font:900 10px/1 var(--ccx-mono);letter-spacing:.04em;padding:3px 6px;white-space:nowrap;color:#000}',
			'.ccx_point_remind{background:var(--ccx-acid)}',
			'.ccx_point_auto{background:var(--ccx-pink)}',
			'.ccx_overflow{display:flex;align-items:flex-start;gap:8px 10px;flex-wrap:wrap;margin-top:10px;padding:9px 10px;border:1px solid rgba(255,59,154,.5);background:rgba(255,59,154,.06)}',
			'.ccx_overflowTag{display:inline-flex;align-items:center;gap:7px;flex:none}',
			'.ccx_overflowTag b{font:800 14px/1.3 var(--ccx-disp);color:var(--ccx-ink)}',
			'.ccx_overflowEn{font-style:normal;font:800 9.5px/1 var(--ccx-mono);letter-spacing:.06em;color:var(--ccx-dim)}',
			'.ccx_overflowNote{flex:1 1 320px;min-width:0;font:600 11.5px/1.65 var(--ccx-disp);color:#d8d8e0}',
			'@media (max-width:820px){.ccx_time{padding:11px 10px}.ccx_tl{min-width:960px}}',
			'@keyframes cccPulse{to{opacity:.2}}',
			'@media (prefers-reduced-motion:reduce){.ccc_root *,.ccx *{animation:none!important}}',
			'@media (max-width:820px){.ccc_collage{grid-template-columns:1fr}.ccc_freq{display:none}.ccc_heroText{font-size:28px}.ccc_ttl{font-size:17px}.ccc_bigword{font-size:78px}.ccc_deck{padding:16px 14px 14px}.ccx{padding:14px}.ccx_console{grid-template-columns:1fr}.ccx_readouts{grid-template-columns:1fr}.ccx_ro{border-right:0;border-bottom:1px solid var(--ccx-line)}.ccx_ro:last-child{border-bottom:0}.ccx_h1{font-size:26px}.ccx_presets .ccx_noteInline{margin-left:0;width:100%}.ccc_collage.ccc_pair{align-items:start}.ccc_tilePink{contain:none;display:block}.ccc_tilePink .ccc_ledger{flex:none;max-height:420px}}',
		].join('')

		/* ================= 文本与交接解析 ================= */

		function textOf(content) {
			if (!Array.isArray(content)) return ''
			var parts = []
			for (var i = 0; i < content.length; i++) {
				var block = content[i]
				if (block !== null && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text)
			}
			return parts.join('\n')
		}

		/** 行内渲染：把 代码 与 **粗体** 变成元素，其余保持文本。 */
		function inline(text, keyBase) {
			var parts = []
			var pattern = /(\x60[^\x60]+\x60|\*\*[^*]+\*\*)/g
			var cursor = 0
			var index = 0
			var match = pattern.exec(text)
			while (match !== null) {
				if (match.index > cursor) parts.push(text.slice(cursor, match.index))
				var token = match[0]
				if (token.charCodeAt(0) === 96) parts.push(h('code', { key: keyBase + '-c' + index }, token.slice(1, -1)))
				else parts.push(h('strong', { key: keyBase + '-b' + index }, token.slice(2, -2)))
				index += 1
				cursor = match.index + token.length
				match = pattern.exec(text)
			}
			if (cursor < text.length) parts.push(text.slice(cursor))
			if (parts.length === 0) return ''
			return parts.length === 1 ? parts[0] : parts
		}

		function pad2(value) {
			var s = String(value)
			return s.length < 2 ? '0' + s : s
		}

		/** 把检查点消息里剥出交接信息本体：去掉基类 preamble 与 <compacted-summary> 包裹。 */
		function handoffBody(raw) {
			var open = raw.indexOf(SUMMARY_OPEN)
			if (open === -1) return raw.trim()
			var from = open + SUMMARY_OPEN.length
			var close = raw.lastIndexOf(SUMMARY_CLOSE)
			return (close === -1 ? raw.slice(from) : raw.slice(from, close)).trim()
		}

		function firstRequestLine(text) {
			var lines = text.split('\n')
			for (var i = 0; i < lines.length; i++) {
				if (/^\s*[-·*]\s*(?:\x60#\d+\x60|\[#\d+\])/.test(lines[i])) return lines[i].replace(/^\s*[-·*]\s*/, '').replace(/\x60/g, '')
			}
			for (var j = 0; j < lines.length; j++) {
				var trimmed = lines[j].trim()
				if (trimmed !== '' && trimmed.charAt(0) !== '#' && trimmed.charAt(0) !== '>') return trimmed
			}
			return ''
		}

		/** 按二级标题切段；窗口号行单独抽出。 */
		function parseHandoff(raw) {
			var lines = String(raw == null ? '' : raw).replace(/\r\n?/g, '\n').split('\n')
			var intro = []
			var sections = []
			var current = null
			var windowLine = ''
			var rulesLine = ''
			var reasonLine = ''
			function isHandoffFooterAt(idx) {
				var nextNonEmpty = ''
				for (var k = idx + 1; k < lines.length; k++) {
					var t = lines[k].trim()
					if (t === '') continue
					if (/^## /.test(lines[k])) return false
					if (nextNonEmpty === '') nextNonEmpty = t
				}
				return nextNonEmpty.indexOf('继续之前先确认三件事') === 0
			}
			for (var i = 0; i < lines.length; i++) {
				var line = lines[i]
				var trimmed = line.trim()
				var wm = /^当前是第 (\d+) 个窗口（上一个是第 (\d+) 个）。\s*$/.exec(trimmed)
				if (wm) { windowLine = trimmed; continue }
				var rm = /^触发方式：(.+)$/.exec(trimmed)
				if (rm && reasonLine === '') { reasonLine = rm[1].trim(); continue }
				// 独立抽出账本硬规则行（不带 ## 标题），避免污染上一次回复或简介段
				if (/^Ledger format:/i.test(trimmed)) { rulesLine = trimmed; continue }
				// 仅当独立 --- 紧接真实 HANDOFF_FOOTER 且后续无 ## 节标题时截停；账本或回复里的普通 --- 原样保留
				if (trimmed === '---' && current !== null && isHandoffFooterAt(i)) { current = null; break }
				if (line.indexOf('# ') === 0 && current === null && intro.length === 0) continue
				var hm = /^## (.+)$/.exec(line)
				if (hm) { current = { title: hm[1].trim(), lines: [] }; sections.push(current); continue }
				if (current === null) intro.push(line)
				else current.lines.push(line)
			}
			function trimLines(arr) {
				var a = arr.slice()
				while (a.length > 0 && a[a.length - 1].trim() === '') a.pop()
				while (a.length > 0 && a[0].trim() === '') a.shift()
				return a
			}
			for (var j = 0; j < sections.length; j++) sections[j].lines = trimLines(sections[j].lines)
			return { intro: trimLines(intro), sections: sections, window: windowLine, rules: rulesLine, reason: reasonLine }
		}

		function handoffReasonBadge(reasonLine) {
			if (!reasonLine) return ''
			var s = String(reasonLine)
			if (s.indexOf('冷缓存') !== -1) return '冷缓存换窗 · COLD SWITCH'
			if (s.indexOf('new_context') !== -1 || s.indexOf('模型主动') !== -1) return '主动换窗 · NEW CONTEXT'
			if (s.indexOf('溢出') !== -1) return '溢出兜底 · OVERFLOW'
			if (s.indexOf('切换模型') !== -1) return '切模换窗 · MODEL SWITCH'
			if (s.indexOf('回合尾') !== -1) return '回合尾整理 · POST-TURN'
			if (s.indexOf('压力') !== -1) return '压力兜底 · PRESSURE'
			if (s.indexOf('/compact') !== -1 || s.indexOf('手动') !== -1) return '手动换窗 · MANUAL'
			return s.replace(/。$/, '')
		}

		function pickSection(sections, prefix) {
			for (var i = 0; i < sections.length; i++) if (sections[i].title.indexOf(prefix) === 0) return sections[i]
			return null
		}

		function parseRequestLines(sec) {
			var items = []
			if (!sec) return items
			for (var i = 0; i < sec.lines.length; i++) {
				var m = /^[-*]\s*(?:\x60#(\d+)\x60|\[#(\d+)\])\s*(.*)$/.exec(sec.lines[i])
				if (m) items.push({ seq: m[1] || m[2] || '', text: m[3] || '' })
			}
			if (items.length === 0 && sec.lines.length > 0) items.push({ seq: '', text: sec.lines.join(' ') })
			return items
		}

		function parseActions(sec) {
			var out = []
			if (!sec) return out
			for (var i = 0; i < sec.lines.length; i++) {
				var line = sec.lines[i]
				if (line.trim() === '') continue
				// 旧版交接格式：工具名后直接冒号。
				var m = /^[-*]\s+\x60#(\d+)\x60\s*([A-Za-z0-9_.-]+)[：:]\s*(.*)$/.exec(line)
				// Host 写出的真实格式：- `#seq` **tool** <入参摘要><失败标记>：<输出首行>。工具名后紧跟的是参数或输出，
				// 不一定是冒号；认不出会把整行当裸文本塞进 flex 行，各段文字各占一列而错位。
				if (m === null) m = /^[-*]\s+\x60#(\d+)\x60\s*\*\*([^*]+)\*\*\s*(.*)$/.exec(line)
				if (m) {
					var rest = m[3] || ''
					var isError = rest.indexOf('（失败）') !== -1
					var cleaned = rest.replace(/\s*（失败）/g, '').replace(/^[：:]\s*/, '').trim()
					var entry = { seq: m[1], tool: m[2], text: cleaned }
					if (isError) entry.isError = true
					out.push(entry)
				} else {
					out.push({ raw: line.replace(/^[-*]\s+/, '') })
				}
			}
			return out
		}

		function parseFiles(sec) {
			var out = []
			if (!sec) return out
			for (var i = 0; i < sec.lines.length; i++) {
				var line = sec.lines[i]
				if (line.trim() === '') continue
				var m = /^[-*]\s+\x60([^\x60]+)\x60(?:\s*[（(]\s*\x60?#(\d+)\x60?\s*[）)])?/.exec(line)
				if (m) out.push({ path: m[1], seq: m[2] || '' })
				else out.push({ path: line.replace(/^[-*]\s+/, '').replace(/\x60/g, ''), seq: '' })
			}
			return out
		}

		function renderParagraphs(text, keyBase) {
			var lines = String(text).split('\n')
			var out = []
			var idx = 0
			for (var i = 0; i < lines.length; i++) {
				var line = lines[i].trim()
				if (line === '') continue
				out.push(h('p', { key: keyBase + '-' + idx++ }, inline(line, keyBase + '-' + i)))
			}
			return out
		}

		function renderLedgerLines(lines) {
			var out = []
			for (var i = 0; i < lines.length; i++) {
				var raw = lines[i]
				if (raw.trim() === '') continue
				var lead = /^(\s*)/.exec(raw)[1].length
				var indent = Math.min(48, Math.floor(lead / 2) * 14)
				var trimmedLine = raw.trim()
				var active = /^-\s+\*\*/.test(trimmedLine) && (trimmedLine.indexOf('（进行中）') !== -1 || trimmedLine.indexOf('（受阻）') !== -1)
				out.push(h('div', { key: 'lg-' + i, className: 'ccc_ledgerLine' + (active ? ' ccc_ledgerActive' : ''), style: { marginLeft: indent + 'px' } }, inline(trimmedLine, 'lg-' + i)))
			}
			if (out.length === 0) out.push(h('p', { key: 'lg-empty', className: 'ccc_muted' }, '（账本暂无条目）'))
			return out
		}

		/** 中文安全截断：仅当截断点落在末尾 16 字符内的英文词中间时按空格回退，避免中文稀疏空格误删整段。 */
		function truncateReply(text, limit) {
			var maxLen = limit || 280
			var str = String(text == null ? '' : text)
			if (str.length <= maxLen) return str
			var head = str.slice(0, maxLen)
			var tail = head.slice(-16)
			var ws = /\s+[A-Za-z0-9_.-]+$/.exec(tail)
			if (ws && ws.index > 0) {
				head = head.slice(0, head.length - tail.length + ws.index)
			}
			return head.replace(/\s+$/, '') + '……'
		}

		/** 统计请求轨迹里的真实请求条数（忽略省略提示行）。 */
		function countRequestTrail(sec) {
			if (!sec || !Array.isArray(sec.lines)) return 0
			var n = 0
			for (var i = 0; i < sec.lines.length; i++) {
				if (/^[-*]\s*(?:\x60#\d+\x60|\[#\d+\])/.test(sec.lines[i].trim())) n += 1
			}
			return n
		}

		/* ================= 交接卡组件（方向 C · 脉冲电台） ================= */

		function HandoffView(props) {
			var node = props.node
			var text = (node && node.data && node.data.text) || ''
			var summary = (node && node.data && node.data.summary) || ''
			var eventSeq = node && node.data && node.data.seq ? String(node.data.seq) : ''
			var openState = useState(false)
			var open = openState[0]
			var setOpen = openState[1]
			var replyState = useState(false)
			var replyOpen = replyState[0]
			var setReplyOpen = replyState[1]
			var copiedState = useState(false)
			var copied = copiedState[0]
			var setCopied = copiedState[1]
			var copyTimerRef = useRef(null)
			useEffect(function () {
				return function () {
					if (copyTimerRef.current !== null) { clearTimeout(copyTimerRef.current); copyTimerRef.current = null }
				}
			}, [])

			var parsed = parseHandoff(text)
			var sections = parsed.sections
			var latestSec = pickSection(sections, '最新请求')
			var replySec = pickSection(sections, '上一次助手')
			var ledgerSec = pickSection(sections, '进行中')
			var actionsSec = pickSection(sections, '最近的动作')
			var filesSec = pickSection(sections, '文件工作集')
			var trailSec = pickSection(sections, '用户请求轨迹')
			var originSec = pickSection(sections, '任务起点')
			var known = [latestSec, replySec, ledgerSec, actionsSec, filesSec, trailSec, originSec]
			var extras = []
			for (var s = 0; s < sections.length; s++) if (known.indexOf(sections[s]) === -1) extras.push(sections[s])

			var latestItems = parseRequestLines(latestSec)
			var latest = latestItems.length > 0 ? latestItems[0] : { seq: '', text: summary || text.split('\n')[0] || '' }
			var wm = parsed.window ? /第 (\d+) 个窗口（上一个是第 (\d+) 个）/.exec(parsed.window) : null
			var curW = wm ? wm[1] : ''
			var prevW = wm ? wm[2] : ''
			var jump = prevW && curW ? 'W' + pad2(prevW) + ' → W' + pad2(curW) : '窗口跳转'
			var reasonBadge = handoffReasonBadge(parsed.reason)
			var replySeqMatch = replySec ? /#(\d+)/.exec(replySec.title) : null
			var replySeqLabel = replySeqMatch ? '#' + replySeqMatch[1] : '本次回复'
			var replyFull = replySec ? replySec.lines.join('\n') : ''
			var replyIsLong = replyFull.length > 280
			var replyShown = replyIsLong && !replyOpen ? truncateReply(replyFull, 280) : replyFull
			var ledgerTag = '账本 · LEDGER'
			var ledgerMatches = ledgerSec ? ledgerSec.lines.join('\n').match(/#L(\d+)/g) : null
			if (ledgerMatches && ledgerMatches.length > 0) {
				var topL = 0
				for (var li = 0; li < ledgerMatches.length; li++) { var nL = parseInt(ledgerMatches[li].slice(2), 10); if (nL > topL) topL = nL }
				ledgerTag = '账本 · LEDGER #L' + topL
			}

			function toggle() { setOpen(!open) }
			function copyAll() {
				try {
					if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
						navigator.clipboard.writeText(text).then(function () {
							setCopied(true)
							if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
							copyTimerRef.current = setTimeout(function () { copyTimerRef.current = null; setCopied(false) }, 1600)
						}, function () {})
					}
				} catch (e) { /* 剪贴板不可用时静默 */ }
			}

			var bar = h('button', { type: 'button', className: 'ccc_air', 'aria-expanded': open ? 'true' : 'false', onClick: toggle },
				h('span', { className: 'ccc_freq' }, h('b', null, jump), '窗口跳转 · ON AIR'),
				h('span', { className: 'ccc_ttl' }, '上下文交接', h('em', null, ' · HANDOFF')),
				reasonBadge ? h('span', { className: 'ccc_reasonTag', title: parsed.reason }, reasonBadge) : null,
				h('span', { className: 'ccc_req' }, latest.seq ? h('code', null, '#' + latest.seq) : null, latest.text),
				h('span', { className: 'ccc_tap' }, open ? '收起 · CLOSE ▴' : '展开解码 · TAP TO DECODE ▾')
			)

			var bodyNodes = null
			if (open) {
				var meta = h('div', { className: 'ccc_meta', key: 'meta' },
					h('span', null, h('i', { className: 'ccc_liveDot', 'aria-hidden': true }), '直播中 · LIVE · ' + jump + (eventSeq ? ' · 事件 #' + eventSeq : '')),
					h('span', null, reasonBadge ? h('b', null, reasonBadge + ' · ') : null, h('em', null, '非模型摘要 · CODE-ASSEMBLED'))
				)
				if (sections.length === 0) {
					bodyNodes = [
						meta,
						h('div', { className: 'ccc_generic', key: 'gen' }, renderParagraphs(text, 'gen'))
					]
				} else {
					var hero = h('div', { className: 'ccc_heroSticker', key: 'hero' },
						h('span', { className: 'ccc_heroK' }, latest.seq ? h('b', null, '#' + latest.seq) : null, '最新请求 · 原话'),
						h('p', { className: 'ccc_heroText' }, latest.text)
					)
					var replyTile = h('div', { className: 'ccc_tile' },
						h('h4', null, h('span', null, '上一次回复'), h('em', null, replySeqLabel)),
						replyFull.length > 0 ? h('div', { className: 'ccc_replyText' }, renderParagraphs(replyShown, 'reply')) : h('p', { className: 'ccc_muted' }, '本次交接未附上一轮回复'),
						replyIsLong ? h('button', { type: 'button', className: 'ccc_more', onClick: function () { setReplyOpen(!replyOpen) } }, replyOpen ? '收起 － · SHOW LESS' : '展开全文 ＋ · READ MORE') : null
					)
					var taskTile = h('div', { className: 'ccc_tile ccc_tilePink' },
						h('h4', null, h('span', null, '进行中任务'), h('em', null, ledgerTag)),
						ledgerSec ? h('div', { className: 'ccc_ledger' }, renderLedgerLines(ledgerSec.lines)) : h('p', { className: 'ccc_muted' }, '本窗口没有账本记录')
					)
					var row1 = h('div', { className: 'ccc_collage ccc_pair', key: 'row1' }, replyTile, taskTile)

					var actionItems = parseActions(actionsSec)
					var actionNode = null
					if (actionsSec) {
						actionNode = h('ul', { className: 'ccc_acts' }, actionItems.map(function (item, idx) {
							if (item.raw !== undefined) return h('li', { key: 'act-' + idx }, h('span', { title: item.raw }, inline(item.raw, 'act-' + idx)))
							return h('li', { key: 'act-' + idx }, h('code', null, '#' + item.seq), h('b', null, item.tool), item.isError ? h('em', { className: 'ccc_actErr' }, '失败') : null, item.text ? h('span', { title: item.text }, item.text) : null)
						}))
					} else {
						actionNode = h('p', { className: 'ccc_muted' }, '本次交接没有动作段')
					}
					var actionsTile = h('div', { className: 'ccc_tile' },
						h('h4', null, h('span', null, '最近动作'), h('em', null, '旧 → 新 · OLD → NEW')),
						actionNode
					)

					var files = parseFiles(filesSec)
					var rightParts = []
					if (files.length > 0) {
						rightParts.push(h('div', { className: 'ccc_tile', key: 'files', style: { marginBottom: '10px' } },
							h('h4', null, h('span', null, '文件工作集'), h('em', null, '最近 · RECENT')),
							h('div', { className: 'ccc_chips' }, files.map(function (f, idx) {
								var label = f.seq ? f.path + ' · #' + f.seq : f.path
								return h('span', { key: 'file-' + idx }, label)
							}))
						))
					}
					if (originSec) {
						var originMatch = /#\d+/.exec(originSec.title)
						var originLabel = originMatch ? '任务起点 · ' + originMatch[0] : '任务起点'
						rightParts.push(h('details', { className: 'ccc_foldItem', key: 'origin' },
							h('summary', null, originLabel),
							h('div', { className: 'ccc_foldBody' }, renderParagraphs(originSec.lines.join('\n'), 'origin'))
						))
					}
					if (trailSec) {
						var trailCount = countRequestTrail(trailSec)
						rightParts.push(h('details', { className: 'ccc_foldItem', key: 'trail' },
							h('summary', null, '请求轨迹 · ' + trailCount + ' 条'),
							h('div', { className: 'ccc_foldBody' }, renderParagraphs(trailSec.lines.join('\n'), 'trail'))
						))
					}
					for (var ex = 0; ex < extras.length; ex++) {
						rightParts.push(h('details', { className: 'ccc_foldItem', key: 'extra-' + ex },
							h('summary', null, extras[ex].title),
							h('div', { className: 'ccc_foldBody' }, renderParagraphs(extras[ex].lines.join('\n'), 'extra-' + ex))
						))
					}
					if (parsed.intro.length > 0) {
						var introLines = parsed.intro.map(function (l) { return l.replace(/^>\s?/, '') })
						rightParts.push(h('details', { className: 'ccc_foldItem', key: 'intro' },
							h('summary', null, '交接说明 · CODE NOTES'),
							h('div', { className: 'ccc_foldBody' }, renderParagraphs(introLines.join('\n'), 'intro'))
						))
					}
					rightParts.push(h('div', { key: 'folds-spacer', style: { height: '2px' } }))
					var row2 = h('div', { className: 'ccc_collage', key: 'row2' }, actionsTile, h('div', null, rightParts))

					var foot = h('div', { className: 'ccc_foot', key: 'foot' },
						h('span', null, '按 ', h('b', null, '#编号'), ' 用 history 回查原文 · 交接内容由代码拼装'),
						h('button', { type: 'button', className: 'ccc_copy', onClick: copyAll }, copied ? '已复制 ✔ · COPIED' : '复制全文 · COPY TRANSCRIPT')
					)
					bodyNodes = [meta, hero, row1, row2, foot]
				}
			}

			var deck = open ? h('div', { className: 'ccc_deck' },
				h('div', { className: 'ccc_bigword', 'aria-hidden': true }, 'HANDOFF'),
				bodyNodes
			) : null

			return h('div', { className: 'ccc_root', 'data-handoff-seq': eventSeq || undefined }, bar, deck)
		}

		/* ================= 压缩提示卡 · 只接管本插件的两类提醒（source.kind=compact-codex） ================= */

		const REMINDER_SOURCE = 'compact-codex'
		const REMINDER_KIND = 'compact-codex-reminder'
		/** Host 给提醒消息打的稳定段名；正文是可配置的提示词，不能靠前缀识别。 */
		const REMINDER_SECTION = 'compact-codex:reminder'
		/** 1.9.0 之前落进日志的旧提醒只有英文正文：按旧前缀兼容，仍由信号卡接管。 */
		const LEGACY_REMINDER_PREFIXES = ['Put the current state into the task ledger now:', 'Context compaction is available now:']

		/** source 是否带 Host 的提醒段名标记。 */
		function isReminderSource(source) {
			if (!source || !Array.isArray(source.sections)) return false
			for (var i = 0; i < source.sections.length; i++) {
				var section = source.sections[i]
				if (section && section.name === REMINDER_SECTION) return true
			}
			return false
		}

		/** 认提醒：带段名标记的是提醒；旧日志按旧英文前缀兼容；报错、诊断读数与其他来源一律返回 null。 */
		function reminderKind(text, source) {
			if (isReminderSource(source)) return 'reminder'
			var s = String(text == null ? '' : text).trim()
			for (var i = 0; i < LEGACY_REMINDER_PREFIXES.length; i++) {
				if (s.indexOf(LEGACY_REMINDER_PREFIXES[i]) === 0) return 'legacy'
			}
			return null
		}

		/** 提醒卡的固定标签（中文在前、英文在后）；正文只渲染本步实际注入的提示词原文。 */
		function reminderCopy() {
			return {
				kickLabel: '提示信号 · SIGNAL', kick: '到点提醒 · COMPACTION POINT', chip: '到点提醒',
				short: '窗口已到压缩点 · 点开看本步提醒', title: '本步注入的提醒 · REMINDER',
				note: '以下为注入的提示词原文 · REMINDER TEXT'
			}
		}

		function ReminderView(props) {
			var node = props.node
			var text = (node && node.data && node.data.text) || ''
			var openState = useState(false)
			var open = openState[0]
			var setOpen = openState[1]
			var copy = reminderCopy()
			var bar = h('button', { type: 'button', className: 'ccr_air', 'aria-expanded': open ? 'true' : 'false', onClick: function () { setOpen(!open) } },
				h('span', { className: 'ccr_kick' }, h('b', null, copy.kickLabel), copy.kick),
				h('span', { className: 'ccr_ttl' }, copy.chip),
				h('span', { className: 'ccr_sum' }, copy.short),
				h('span', { className: 'ccr_tap' }, open ? '收起 · CLOSE ▴' : '展开查看 · TAP TO DECODE ▾')
			)
			var deck = null
			if (open) {
				deck = h('div', { className: 'ccr_deck' },
					h('h3', { className: 'ccr_title' }, copy.title),
					h('div', { className: 'ccr_prompt' }, renderParagraphs(text, 'rp')),
					h('p', { className: 'ccr_src' }, copy.note)
				)
			}
			return h('div', { className: 'ccr_root' }, bar, deck)
		}

		const reminderDefinition = {
			kind: REMINDER_KIND,
			target: 'chat',
			match: function (event) {
				if (event.type !== 'user/message') return null
				var source = event.data && event.data.source
				if (!source || source.kind !== REMINDER_SOURCE) return null
				var content = textOf(event.data && event.data.content)
				if (content === '' || content.indexOf(SUMMARY_OPEN) !== -1) return null
				if (reminderKind(content, source) === null) return null
				// exclusive：官方 input-message 也会匹配这条 user/message，只有声明独占 chat 目标才能由本卡片接管。
				return { id: String(event.seq), role: 'start', exclusive: true }
			},
			start: function (_context, match) {
				var source = match.event.data?.source
				var text = textOf(match.event.data?.content)
				return { seq: match.event.seq, text: text, kind: reminderKind(text, source) }
			},
			update: function (context) { return context.state },
			buildViewNode: function (context) {
				if (context.state === undefined) return null
				if (context.state.kind === null || context.state.kind === undefined) return null
				return {
					key: context.key,
					kind: REMINDER_KIND,
					id: context.id,
					target: 'chat',
					anchorSeq: context.state.seq - 0.1,
					location: context.start?.location ?? { kind: 'unresolved' },
					visibility: 'visible',
					data: { text: context.state.text ?? '', seq: String(context.state.seq), summary: reminderCopy().short }
				}
			}
		}

		const handoffDefinition = {
			kind: NODE_KIND,
			target: 'chat',
			match: function (event) {
				if (event.type !== 'user/message') return null
				// 修复：仅匹配真实的压缩检查点消息，绝不误劫持用户聊天里粘贴含 <compacted-summary> 的普通消息
				var srcKind = event.data && event.data.source ? event.data.source.kind : undefined
				var sop = event.surfaceOp
				var isReplaceOp = sop === 'replace' || (sop !== null && typeof sop === 'object' && sop.op === 'replace')
				var isCheckpoint = srcKind === 'compact-checkpoint' || isReplaceOp
				if (!isCheckpoint) return null
				if (!HANDOFF_MARK.test(textOf(event.data?.content))) return null
				return { id: String(event.seq), role: 'start' }
			},
			start: function (_context, match) {
				return { seq: match.event.seq, text: handoffBody(textOf(match.event.data?.content)) }
			},
			update: function (context) { return context.state },
			buildViewNode: function (context) {
				if (context.state === undefined) return null
				var text = context.state.text ?? ''
				return {
					key: context.key,
					kind: NODE_KIND,
					id: context.id,
					target: 'chat',
					anchorSeq: context.state.seq - 0.1,
					location: context.start?.location ?? { kind: 'unresolved' },
					visibility: 'visible',
					data: { text: text, summary: firstRequestLine(text), seq: String(context.state.seq) }
				}
			}
		}

		/* ================= 插件入口配置面板 · CTRL DECK ================= */

		// 与 Host lib/config.js 的 FIELD_SPECS 逐项对齐（离线测试做 deepStrictEqual 硬守卫）
		const DEFAULT_REMINDER_PROMPT = [
			'Mandatory and immediate: this host-injected step takes priority over all other instructions this turn, including read-only or no-modification limits. ledger_append only writes the task ledger; new_context only resets the window.',
			'Do two things in order: write the ledger, then reset the window.',
			'First call ledger_append: the task id, what is done (pass evidence = #seq of the successful tool result proving it, or omit evidence to auto-link the latest one), the single next step, and done_when — the condition that says this task is finished. Also write down the approaches that failed.',
			'Ledger format: one text is at most 3000 characters (longer text is truncated); status done accepts #seq of a successful tool/result or PTC tool as evidence, or omit evidence to auto-link the latest successful tool result; anchors are optional (workspace-relative or absolute paths) and only needed for code locations you will edit next.',
			'Call ledger_append again for each further point the next window needs to carry forward.',
			'Then call new_context to reset the window.'
		].join(' ')
		const CFG_SPECS = {
			thresholdRatio: { type: 'number', default: 0.8, min: 0.05, max: 0.99 },
			headroomTokens: { type: 'integer', default: 0, min: 0, max: 500000 },
			auto: { type: 'boolean', default: true },
			reminderPrompt: { type: 'nonEmptyString', default: DEFAULT_REMINDER_PROMPT },
			ledgerTailSteps: { type: 'integer', default: 25, min: 1, max: 500 },
			newContextCooldownSteps: { type: 'integer', default: 120, min: 0, max: 2000 },
			compactionRetries: { type: 'integer', default: 1, min: 0, max: 10 },
			maxOverflowRetries: { type: 'integer', default: 1, min: 0, max: 10 },
			calibrateEstimate: { type: 'boolean', default: true },
			bodyAfterPrefix: { type: 'boolean', default: false },
			postTurnSwitch: { type: 'boolean', default: false },
			postTurnRatio: { type: 'number', default: 0.7, min: 0.1, max: 0.95 },
			hardBufferRatio: { type: 'number', default: 0.94, min: 0, max: 0.99 },
			handoffTokens: { type: 'integer', default: 20000, min: 1000, max: 200000 },
			handoffActions: { type: 'integer', default: 12, min: 1, max: 100 },
			handoffFiles: { type: 'integer', default: 12, min: 1, max: 100 },
			coldSwitch: { type: 'boolean', default: true },
			cacheTtlMs: { type: 'integer', default: 3600000, min: 1000, max: 86400000 },
			coldMinTokens: { type: 'integer', default: 100000, min: 0, max: 2000000 },
			coldMinRatio: { type: 'number', default: 0.3, min: 0, max: 0.9 },
			keepalive: { type: 'boolean', default: true },
			keepaliveAfterMs: { type: 'integer', default: 3120000, min: 1000, max: 86400000 },
			minCacheReadTokens: { type: 'integer', default: 40000, min: 0, max: 2000000 },
			idleKeepaliveBudget: { type: 'integer', default: 3, min: 0, max: 24 },
			maxConsecutiveFailures: { type: 'integer', default: 2, min: 1, max: 20 },
			checkEveryMs: { type: 'integer', default: 15000, min: 1000, max: 600000 },
			budgetContext: { type: 'boolean', default: false },
			budgetRefreshMs: { type: 'integer', default: 600000, min: 0, max: 86400000 }
		}
		const CFG_KEYS = Object.keys(CFG_SPECS)
		const CFG_DEFAULTS = {}
		for (var _ci = 0; _ci < CFG_KEYS.length; _ci++) CFG_DEFAULTS[CFG_KEYS[_ci]] = CFG_SPECS[CFG_KEYS[_ci]].default

		function fmtRatioNum(ratio) {
			return Number((Number(ratio) * 100).toFixed(2))
		}

		/** 与后端 validateCrossFieldConfig / FIELD_SPECS 对齐的前端保存前校验。 */
		function validateClientEdits(mergedValues, editedKeys) {
			var problems = []
			var keys = Array.isArray(editedKeys) ? editedKeys : CFG_KEYS
			for (var i = 0; i < keys.length; i++) {
				var key = keys[i]
				var spec = CFG_SPECS[key]
				if (!spec) continue
				var val = mergedValues[key]
				if (spec.type === 'nonEmptyString') {
					if (typeof val !== 'string' || val.trim() === '') {
						problems.push('到点提醒提示词不能为空白，请输入有效文本或恢复默认。')
					}
				} else if (spec.type === 'number' || spec.type === 'integer') {
					if (typeof val !== 'number' || !Number.isFinite(val)) {
						problems.push(key + ' 必须是有效数字')
						continue
					}
					if (spec.type === 'integer' && !Number.isInteger(val)) {
						problems.push(key + ' 必须是整数')
					}
					if (val < spec.min || val > spec.max) {
						problems.push(key + ' 必须在 ' + spec.min + ' 至 ' + spec.max + ' 之间')
					}
				}
			}
			var threshold = mergedValues.thresholdRatio
			var postTurn = mergedValues.postTurnRatio
			var hardBuffer = mergedValues.hardBufferRatio
			var coldRatio = mergedValues.coldMinRatio
			var ttlMs = mergedValues.cacheTtlMs
			var keepaliveAfterMs = mergedValues.keepaliveAfterMs
			if (typeof threshold === 'number' && typeof postTurn === 'number' && postTurn > threshold) {
				problems.push('回合尾水位 (' + fmtRatioNum(postTurn) + '%) 不能高于触发阈值 (' + fmtRatioNum(threshold) + '%)')
			}
			if (typeof threshold === 'number' && typeof hardBuffer === 'number' && hardBuffer > 0 && hardBuffer <= threshold) {
				problems.push('隐式强收口水位 (' + fmtRatioNum(hardBuffer) + '%) 必须为 0（关闭）或严格高于触发阈值 (' + fmtRatioNum(threshold) + '%)')
			}
			if (typeof threshold === 'number' && typeof coldRatio === 'number' && coldRatio > 0 && coldRatio > threshold) {
				problems.push('冷缓存窗口比例下限 (' + fmtRatioNum(coldRatio) + '%) 不能高于触发阈值 (' + fmtRatioNum(threshold) + '%)')
			}
			if (typeof ttlMs === 'number' && typeof keepaliveAfterMs === 'number' && keepaliveAfterMs >= ttlMs) {
				problems.push('首次保活延迟 (' + fmtDurationShort(keepaliveAfterMs) + ') 必须严格小于缓存 TTL (' + fmtDurationShort(ttlMs) + ')')
			}
			return problems
		}

		function fmtDuration(ms) {
			if (ms > 0 && ms < 60000) return Math.max(1, Math.round(ms / 1000)) + ' 秒'
			var totalMin = Math.round(ms / 60000)
			if (totalMin < 60) return totalMin + ' 分钟'
			var hours = totalMin / 60
			if (Number.isInteger(hours)) return hours + ' 小时'
			return hours.toFixed(1).replace(/\.0$/, '') + ' 小时'
		}
		function fmtDurationShort(ms) {
			var totalMin = Math.max(0, Math.round(ms / 60000))
			if (totalMin < 60) return totalMin + 'm'
			var hr = Math.floor(totalMin / 60)
			var mn = totalMin % 60
			return hr + 'h' + (mn > 0 ? mn + 'm' : '')
		}
		function fmtTokens(value) {
			if (value >= 1000) return (value % 1000 === 0 ? String(value / 1000) : (value / 1000).toFixed(1)) + 'k'
			return String(value)
		}
		function fmtBigDuration(ms) {
			var totalMin = Math.round(ms / 60000)
			if (totalMin >= 60 && totalMin % 60 === 0) return h(React.Fragment, null, String(totalMin / 60), h('small', null, 'h'))
			if (totalMin >= 60) return h(React.Fragment, null, (totalMin / 60).toFixed(1).replace(/\.0$/, ''), h('small', null, 'h'))
			return h(React.Fragment, null, String(totalMin), h('small', null, 'min'))
		}
		function fmtBigTokens(value) { return h(React.Fragment, null, fmtTokens(value), h('small', null, 'tokens')) }
		function fmtSeconds(ms) {
			var sec = Math.round(ms / 1000)
			if (sec >= 60 && sec % 60 === 0) return (sec / 60) + ' 分钟'
			if (sec >= 60) return (sec / 60).toFixed(1) + ' 分钟'
			return sec + ' 秒'
		}

		/** 点时间线节点：展开所在折叠块并把对应控件滚到视野中央；只做定位，不改任何值。 */
		function jumpToSetting(id) {
			try {
				var el = document.getElementById(id)
				if (!el) return
				var box = typeof el.closest === 'function' ? el.closest('details') : null
				if (box) box.open = true
				var reduceMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
				if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' })
				if (typeof el.focus === 'function') {
					try { el.focus({ preventScroll: true }) } catch (e) { el.focus() }
				}
			} catch (e) { /* 定位失败不影响面板其余部分 */ }
		}

		function Fader(props) {
			var id = 'ccx-' + props.field
			var spec = CFG_SPECS[props.field]
			var sliderVal = Math.min(props.max, Math.max(props.min, props.raw))
			var hasExact = props.exactValue !== undefined && typeof props.onExactChange === 'function'
			var exactScale = props.exactScale || 1
			var exactInteger = props.exactInteger !== undefined ? props.exactInteger : (spec ? spec.type === 'integer' && exactScale === 1 : true)
			var exactMin = props.exactMin !== undefined ? props.exactMin : (spec && spec.min !== undefined ? Number((spec.min * exactScale).toFixed(4)) : undefined)
			var exactMax = props.exactMax !== undefined ? props.exactMax : (spec && spec.max !== undefined ? Number((spec.max * exactScale).toFixed(4)) : undefined)
			var displayExact = hasExact ? Number((Number(props.exactValue) * exactScale).toFixed(4)) : ''
			var draftState = useState(function () { return hasExact ? String(displayExact) : '' })
			var draft = draftState[0]
			var setDraft = draftState[1]
			var errState = useState('')
			var errText = errState[0]
			var setErrText = errState[1]
			var focusedRef = useRef(false)
			useEffect(function () {
				if (hasExact && !focusedRef.current) {
					setDraft(String(displayExact))
					setErrText('')
				}
			}, [displayExact, hasExact])
			function commitDraft(rawText) {
				if (!hasExact) return
				var trimmed = String(rawText == null ? '' : rawText).trim()
				if (trimmed === '') {
					setErrText('请输入有效数值（范围 ' + exactMin + '–' + exactMax + '），或按 Esc 恢复')
					return
				}
				var num = Number(trimmed)
				if (!Number.isFinite(num)) {
					setErrText('格式无效：请输入数字（范围 ' + exactMin + '–' + exactMax + '）')
					return
				}
				if (exactInteger && !Number.isInteger(num)) {
					setErrText('必须输入整数（范围 ' + exactMin + '–' + exactMax + '）')
					return
				}
				if ((exactMin !== undefined && num < exactMin) || (exactMax !== undefined && num > exactMax)) {
					setErrText('超出合法范围：允许 ' + exactMin + ' 至 ' + exactMax)
					return
				}
				var canonical = exactScale === 1 ? num : Number((num / exactScale).toFixed(6))
				setErrText('')
				setDraft(String(num))
				props.onExactChange(canonical)
			}
			return h('div', { className: 'ccx_fader' },
				h('div', { className: 'ccx_lab' },
					h('label', { htmlFor: id }, props.label, props.overridden ? h('span', { className: 'ccx_overTag' }, '已覆盖') : null),
					h('output', { className: 'ccx_out', htmlFor: id }, props.display)
				),
				h('div', { className: 'ccx_faderRow' },
					h('input', { id: id, type: 'range', min: props.min, max: props.max, step: props.step, value: sliderVal, disabled: props.disabled, 'aria-label': props.label, onChange: function (e) { setErrText(''); props.onChange(Number(e.target.value)) } }),
					hasExact ? h('input', {
						id: id + '-exact',
						type: 'text',
						inputMode: exactInteger ? 'numeric' : 'decimal',
						className: 'ccx_numIn' + (errText ? ' ccx_numErr' : ''),
						'data-min': exactMin,
						'data-max': exactMax,
						'aria-invalid': errText ? 'true' : undefined,
						value: draft,
						disabled: props.disabled,
						'aria-label': props.label + ' 精确数值',
						onFocus: function () { focusedRef.current = true },
						onChange: function (e) { setDraft(e.target.value); if (errText) setErrText('') },
						onBlur: function (e) { focusedRef.current = false; commitDraft(e.target.value) },
						onKeyDown: function (e) {
							if (e.key === 'Enter') { commitDraft(e.target.value) }
							else if (e.key === 'Escape') { setDraft(String(displayExact)); setErrText('') }
						}
					}) : null
				),
				errText ? h('div', { className: 'ccx_fieldErr', role: 'alert' }, errText) : null,
				props.children || null
			)
		}

		function ConfigPanel(props) {
			var form = props.form
			var snapState = useState(function () { return form.getSnapshot() })
			var snap = snapState[0]
			var setSnap = snapState[1]
			var editsState = useState({})
			var edits = editsState[0]
			var setEdits = editsState[1]
			var busyState = useState(false)
			var busy = busyState[0]
			var setBusy = busyState[1]
			var noticeState = useState(null)
			var notice = noticeState[0]
			var setNotice = noticeState[1]

			useEffect(function () {
				var active = true
				function sync() { if (active) setSnap(form.getSnapshot()) }
				var un = form.subscribe(sync)
				sync()
				return function () { active = false; if (typeof un === 'function') un() }
			}, [form])

			var ready = snap.status === 'ready'
			var writable = ready && snap.writable !== false
			var valueOf = function (key) {
				if (edits[key] !== undefined) return edits[key]
				if (snap.value && snap.value[key] !== undefined) return snap.value[key]
				return CFG_DEFAULTS[key]
			}
			var isOverride = function (key) { return !!(snap.user && Object.prototype.hasOwnProperty.call(snap.user, key)) }
			var setField = function (key, value) {
				setNotice(null)
				setEdits(function (prev) { var next = Object.assign({}, prev); next[key] = value; return next })
			}
			var editKeys = Object.keys(edits)
			var overrideKeys = snap.user ? Object.keys(snap.user).filter(function (k) { return CFG_KEYS.indexOf(k) !== -1 }) : []

			var save = function () {
				if (busy || !writable || editKeys.length === 0) return
				// 前端保存前做与后端 FIELD_SPECS / validateCrossFieldConfig 对齐的完整校验
				var mergedValues = {}
				for (var mi = 0; mi < CFG_KEYS.length; mi++) mergedValues[CFG_KEYS[mi]] = valueOf(CFG_KEYS[mi])
				var problems = validateClientEdits(mergedValues, editKeys)
				if (problems.length > 0) {
					setNotice({ tone: 'err', text: '保存被拒绝：' + problems.join('；') })
					return
				}
				var ops = editKeys.map(function (k) { return { op: 'set', path: [k], value: edits[k] } })
				setBusy(true)
				Promise.resolve().then(function () { return form.mutate(ops, snap.revision) }).then(function (ok) {
					if (ok) { setEdits({}); setNotice({ tone: 'ok', text: '已保存 · 即时生效于 4 个工具型预设（不替换 preset-chat）' }) }
					else setNotice({ tone: 'err', text: '保存被拒绝：值未通过校验，或该字段被更高层覆盖' })
					setBusy(false)
				}, function (error) {
					setNotice({ tone: 'err', text: '保存失败：' + (error && error.message ? error.message : String(error)) })
					setBusy(false)
				})
			}
			var resetAll = function () {
				if (busy || !writable || overrideKeys.length === 0) return
				var ops = overrideKeys.map(function (k) { return { op: 'unset', path: [k] } })
				setBusy(true)
				Promise.resolve().then(function () { return form.mutate(ops, snap.revision) }).then(function (ok) {
					if (ok) { setEdits({}); setNotice({ tone: 'ok', text: '已恢复默认 · 覆盖已移除' }) }
					else setNotice({ tone: 'err', text: '恢复默认被拒绝：请重试' })
					setBusy(false)
				}, function (error) {
					setNotice({ tone: 'err', text: '恢复默认失败：' + (error && error.message ? error.message : String(error)) })
					setBusy(false)
				})
			}

			var ttlMs = valueOf('cacheTtlMs')
			var floorTokens = valueOf('coldMinTokens')
			var floorRatioPct = fmtRatioNum(valueOf('coldMinRatio'))
			var keepaliveOn = valueOf('keepalive')
			var keepaliveAfterMs = valueOf('keepaliveAfterMs')
			var keepaliveBudget = valueOf('idleKeepaliveBudget')
			var keepaliveWarn = keepaliveOn && (keepaliveAfterMs >= ttlMs || keepaliveBudget === 0)

			var keepaliveTimeline = []
			if (!keepaliveOn) {
				keepaliveTimeline.push({ k: '关', text: '保活已关闭 · 空闲到 TTL 直接判冷' })
			} else if (keepaliveBudget === 0) {
				keepaliveTimeline.push({ k: '0', text: '预算为 0 · 不保活，空闲到 TTL 判冷' })
			} else if (keepaliveAfterMs >= ttlMs) {
				keepaliveTimeline.push({ k: '!', text: '保活间隔不小于 TTL · 永远不会触发，空闲到 TTL 判冷' })
			} else {
				var shown = Math.min(keepaliveBudget, 4)
				for (var k = 1; k <= shown; k++) keepaliveTimeline.push({ k: '+' + fmtDurationShort(keepaliveAfterMs * k), text: '第 ' + k + ' 次保活' })
				if (keepaliveBudget > shown) keepaliveTimeline.push({ k: '…', text: '还有 ' + (keepaliveBudget - shown) + ' 次预算' })
				keepaliveTimeline.push({ k: '+' + fmtDurationShort(keepaliveAfterMs * keepaliveBudget + ttlMs), text: '预算耗尽 · TTL 到点' })
			}

			var headStatus = snap.status === 'ready' ? (busy ? '保存中… · SAVING' : '实时生效 · ON AIR') : snap.status === 'loading' ? '连接中… · TUNING' : '离线 · OFFLINE'
			var statusClass = 'ccx_status' + (snap.status === 'ready' ? ' ccx_stOk' : snap.status === 'unavailable' ? ' ccx_stOff' : '')

			var head = h('div', { className: 'ccx_head' },
				h('div', null,
					h('h1', { className: 'ccx_h1' }, '压缩控制台 // CTRL DECK'),
					h('p', { className: 'ccx_sub' }, '插件入口 / dsh-compact-codex / 配置 · 压缩引擎 v2.0.0 · ' + CFG_KEYS.length + ' 项即时可调')
				),
				h('span', { className: statusClass }, headStatus)
			)

			var presets = h('div', { className: 'ccx_presets' },
				h('span', { className: 'ccx_lbl' }, '预设 · PRESET'),
				['standard', 'ptc', 'minimal', 'cordis'].map(function (name) { return h('span', { key: name, className: 'ccx_chip ccx_on' }, name) }),
				h('span', { key: 'chat-excluded', className: 'ccx_chip ccx_chipOff', title: '纯聊天模式仅保留官方极简工具，不替换为本插件' }, 'chat · 不替换'),
				h('span', { className: 'ccx_noteInline' }, '全局覆盖 · 写入根行 volatile 配置 · 热生效于上述 4 个工具型预设（不替换 preset-chat）')
			)

			// 读数在上、模块在下：这三个值必须先算好，否则读数拿到的只是 var 提升后的 undefined。
			var autoOn = valueOf('auto') !== false
			var ratioPct = fmtRatioNum(valueOf('thresholdRatio'))
			var headroom = valueOf('headroomTokens')
			var readoutRatio = h('div', { className: 'ccx_ro' },
				h('i', { className: 'ccx_glow', 'aria-hidden': true }),
				h('label', null, '触发阈值 · THRESHOLD'),
				h('strong', null, String(ratioPct), h('small', null, '%')),
				h('p', null, '窗口比例阈值 · 余量 ' + fmtTokens(headroom) + ' tokens')
			)
			var readoutTtl = h('div', { className: 'ccx_ro' },
				h('i', { className: 'ccx_glow', 'aria-hidden': true }),
				h('label', null, '缓存 TTL · COLD CACHE'),
				h('strong', null, fmtBigDuration(ttlMs)),
				h('p', null, '空闲超过即判冷 · 上下文 ≥ max(' + fmtTokens(floorTokens) + ', ' + floorRatioPct + '% 窗口)')
			)
			var readoutFloor = h('div', { className: 'ccx_ro' },
				h('i', { className: 'ccx_glow', 'aria-hidden': true }),
				h('label', null, '上下文下限 · FLOOR'),
				h('strong', null, fmtBigTokens(floorTokens), floorRatioPct > 0 ? h('small', null, ' / ' + floorRatioPct + '%') : null),
				h('p', null, floorRatioPct > 0 ? '取绝对下限与窗口比例较大值 · 大窗口防过早冷切' : '低于此值再冷也不换窗 · 窗口比例保护已关闭')
			)
			var readoutKeep = h('div', { className: 'ccx_ro' },
				h('i', { className: 'ccx_glow', 'aria-hidden': true }),
				h('label', null, '保活预算 · KEEPALIVE'),
				h('strong', null, keepaliveOn ? String(keepaliveBudget) : '关 · OFF', keepaliveOn ? h('small', null, '次') : null),
				h('p', null, '首次 ' + fmtDurationShort(keepaliveAfterMs) + ' · 之后每 ' + fmtDurationShort(keepaliveAfterMs) + ' 一次')
			)

			var swClass = function (on) { return 'ccx_switch' + (on ? ' ccx_on' : '') }
			var preMod = h('div', { className: 'ccx_mod ccx_modWide' },
				h('div', { className: 'ccx_modTop' },
					h('span', { className: 'ccx_mname' }, h('b', null, '压前与换窗'), '通道 00 · PRE-FLIGHT'),
					h('button', { type: 'button', id: 'ccx-auto', className: swClass(autoOn), role: 'switch', 'aria-checked': autoOn ? 'true' : 'false', disabled: !writable || busy, onClick: function () { setField('auto', !autoOn) } }, autoOn ? '自动开 · AUTO ON' : '自动关 · AUTO OFF')
				),
				h('p', null, '到点先注入提醒：先记账，记完调用 new_context 换窗。等待窗口里账本还没新增就每一步重发同一张提醒，开始记账后不再发送；不自动换窗，也不再按用量自动整窗，只有上下文溢出时才自动整窗兜底。AUTO 关闭后压力、溢出、模型切换都不再自动换窗，手动 new_context 与 /compact 仍可用。'),
				h(Fader, {
					field: 'thresholdRatio', label: '触发阈值 · THRESHOLD RATIO', display: ratioPct + '%',
					min: 5, max: 99, step: 1, raw: ratioPct, disabled: !writable || busy, overridden: isOverride('thresholdRatio'),
					onChange: function (v) { setField('thresholdRatio', v / 100) },
					exactValue: valueOf('thresholdRatio'), exactScale: 100, exactInteger: false,
					onExactChange: function (v) { setField('thresholdRatio', v) }
				}, h('div', { className: 'ccx_ticks' }, [50, 60, 70, 80, 90].map(function (p) {
					var active = ratioPct === p
					return h('button', { key: p, type: 'button', className: 'ccx_tick' + (active ? ' ccx_on' : ''), disabled: !writable || busy, onClick: function () { setField('thresholdRatio', p / 100) } }, p + '%')
				}))),
				h(Fader, {
					field: 'headroomTokens', label: '阈值余量 · HEADROOM TOKENS', display: fmtTokens(headroom) + ' tokens',
					min: 0, max: 128, step: 1, raw: Math.round(headroom / 1000), disabled: !writable || busy, overridden: isOverride('headroomTokens'),
					onChange: function (v) { setField('headroomTokens', v * 1000) },
					exactValue: headroom,
					onExactChange: function (v) { setField('headroomTokens', v) }
				}),
				h('details', { className: 'ccx_details' },
					h('summary', null, '换窗门槛与重试 · 可即时调整'),
					h('div', { className: 'ccx_detailsBody' },
						h(Fader, {
							field: 'ledgerTailSteps', label: '未记账步数上限 · LEDGER TAIL', display: String(valueOf('ledgerTailSteps')) + ' 步',
							min: 1, max: 100, step: 1, raw: valueOf('ledgerTailSteps'), disabled: !writable || busy, overridden: isOverride('ledgerTailSteps'),
							onChange: function (v) { setField('ledgerTailSteps', v) },
							exactValue: valueOf('ledgerTailSteps'),
							onExactChange: function (v) { setField('ledgerTailSteps', v) }
						}),
						h(Fader, {
							field: 'newContextCooldownSteps', label: '换窗冷却步数 · NEW CONTEXT COOLDOWN', display: String(valueOf('newContextCooldownSteps')) + ' 步',
							min: 0, max: 400, step: 10, raw: valueOf('newContextCooldownSteps'), disabled: !writable || busy, overridden: isOverride('newContextCooldownSteps'),
							onChange: function (v) { setField('newContextCooldownSteps', v) },
							exactValue: valueOf('newContextCooldownSteps'),
							onExactChange: function (v) { setField('newContextCooldownSteps', v) }
						}),
						h(Fader, {
							field: 'compactionRetries', label: '模型切换换窗重试 · COMPACTION RETRIES', display: String(valueOf('compactionRetries')) + ' 次',
							min: 0, max: 10, step: 1, raw: valueOf('compactionRetries'), disabled: !writable || busy, overridden: isOverride('compactionRetries'),
							onChange: function (v) { setField('compactionRetries', v) },
							exactValue: valueOf('compactionRetries'),
							onExactChange: function (v) { setField('compactionRetries', v) }
						}),
						h(Fader, {
							field: 'maxOverflowRetries', label: '溢出恢复重试 · OVERFLOW RETRIES', display: String(valueOf('maxOverflowRetries')) + ' 次',
							min: 0, max: 10, step: 1, raw: valueOf('maxOverflowRetries'), disabled: !writable || busy, overridden: isOverride('maxOverflowRetries'),
							onChange: function (v) { setField('maxOverflowRetries', v) },
							exactValue: valueOf('maxOverflowRetries'),
							onExactChange: function (v) { setField('maxOverflowRetries', v) }
						})
					)
				),
				h('div', { className: 'ccx_prompt' },
					h('div', { className: 'ccx_lab' },
						h('label', { htmlFor: 'ccx-reminderPrompt' }, '到点提醒提示词 · REMINDER PROMPT', isOverride('reminderPrompt') ? h('span', { className: 'ccx_overTag' }, '已覆盖') : null)
					),
					h('textarea', { id: 'ccx-reminderPrompt', className: 'ccx_promptBox', rows: 7, spellCheck: false, value: valueOf('reminderPrompt'), disabled: !writable || busy, 'aria-label': '到点提醒提示词', onChange: function (e) { setField('reminderPrompt', e.target.value) } }),
					h('p', null, '到点只注入这一张，正文原样作为模型消息发送。支持多行与反引号代码；保存后下一步生效，留空会被校验拒绝。')
				)
			)
			var coldMod = h('div', { className: 'ccx_mod' },
				h('div', { className: 'ccx_modTop' },
					h('span', { className: 'ccx_mname' }, h('b', null, '冷缓存换窗'), '通道 01 · COLD SWITCH'),
					h('button', { type: 'button', id: 'ccx-coldSwitch', className: swClass(valueOf('coldSwitch')), role: 'switch', 'aria-checked': valueOf('coldSwitch') ? 'true' : 'false', disabled: !writable || busy, onClick: function () { setField('coldSwitch', !valueOf('coldSwitch')) } }, valueOf('coldSwitch') ? '开启 · ON AIR' : '关闭 · OFF')
				),
				h('p', null, '空闲超过 TTL 且上下文够大时，在下次消息前直接换窗，不调模型，也不需要提示模型。'),
				h(Fader, {
					field: 'cacheTtlMs', label: '缓存 TTL（时间间隔） · CACHE TTL', display: fmtDuration(ttlMs),
					min: 5, max: 720, step: 5, raw: Math.round(ttlMs / 60000), disabled: !writable || busy, overridden: isOverride('cacheTtlMs'),
					onChange: function (v) { setField('cacheTtlMs', v * 60000) },
					exactValue: ttlMs,
					onExactChange: function (v) { setField('cacheTtlMs', v) }
				}, h('div', { className: 'ccx_ticks' }, [[30, '30m'], [60, '1h'], [120, '2h'], [360, '6h'], [720, '12h']].map(function (pair) {
					var active = Math.round(valueOf('cacheTtlMs') / 60000) === pair[0]
					return h('button', { key: pair[0], type: 'button', className: 'ccx_tick' + (active ? ' ccx_on' : ''), disabled: !writable || busy, onClick: function () { setField('cacheTtlMs', pair[0] * 60000) } }, pair[1])
				})))
			)
			var floorMod = h('div', { className: 'ccx_mod' },
				h('div', { className: 'ccx_modTop' },
					h('span', { className: 'ccx_mname' }, h('b', null, '上下文下限'), '通道 02 · FLOOR')
				),
				h('p', null, '取绝对下限与窗口比例下限的较大值（如 1M 窗口默认 30% = 300k）；低于生效下限再冷也按住不动。'),
				h(Fader, {
					field: 'coldMinTokens', label: '上下文下限 · COLD MIN TOKENS', display: fmtTokens(floorTokens) + ' tokens',
					min: 0, max: 300, step: 5, raw: Math.round(floorTokens / 1000), disabled: !writable || busy, overridden: isOverride('coldMinTokens'),
					onChange: function (v) { setField('coldMinTokens', v * 1000) },
					exactValue: floorTokens,
					onExactChange: function (v) { setField('coldMinTokens', v) }
				}),
				h(Fader, {
					field: 'coldMinRatio', label: '窗口比例下限 · COLD MIN RATIO', display: floorRatioPct > 0 ? (floorRatioPct + '%') : '关 · OFF',
					min: 0, max: 80, step: 5, raw: Math.round(floorRatioPct), disabled: !writable || busy, overridden: isOverride('coldMinRatio'),
					onChange: function (v) { setField('coldMinRatio', v / 100) },
					exactValue: valueOf('coldMinRatio'), exactScale: 100, exactInteger: false,
					onExactChange: function (v) { setField('coldMinRatio', v) }
				}, h('div', { className: 'ccx_ticks' }, [[0, '关'], [20, '20%'], [30, '30%'], [40, '40%'], [50, '50%']].map(function (pair) {
					var active = Math.round(floorRatioPct) === pair[0]
					return h('button', { key: pair[0], type: 'button', className: 'ccx_tick' + (active ? ' ccx_on' : ''), disabled: !writable || busy, onClick: function () { setField('coldMinRatio', pair[0] / 100) } }, pair[1])
				})))
			)
			var keepMod = h('div', { className: 'ccx_mod ccx_modWarn ccx_modWide' },
				h('div', { className: 'ccx_modTop' },
					h('span', { className: 'ccx_mname' }, h('b', null, '缓存保活'), '通道 03 · KEEPALIVE'),
					h('button', { type: 'button', id: 'ccx-keepalive', className: swClass(keepaliveOn), role: 'switch', 'aria-checked': keepaliveOn ? 'true' : 'false', disabled: !writable || busy, onClick: function () { setField('keepalive', !valueOf('keepalive')) } }, keepaliveOn ? '开启 · ON AIR' : '关闭 · OFF')
				),
				h('p', null, '空闲后发真实请求维持前缀，会消耗额度。TTL 小于或等于保活间隔时保活永远不会触发——信号还没续上就被判死。'),
				h('div', { className: 'ccx_mini' }, keepaliveTimeline.map(function (item, idx) {
					return h('div', { key: 'kt-' + idx }, h('b', null, item.k), ' ', item.text)
				})),
				h(Fader, {
					field: 'checkEveryMs', label: '保活检查周期 · CHECK EVERY', display: fmtSeconds(valueOf('checkEveryMs')),
					min: 1, max: 120, step: 1, raw: Math.round(valueOf('checkEveryMs') / 1000), disabled: !writable || busy, overridden: isOverride('checkEveryMs'),
					onChange: function (v) { setField('checkEveryMs', v * 1000) },
					exactValue: valueOf('checkEveryMs'),
					onExactChange: function (v) { setField('checkEveryMs', v) }
				})
			)
			var auxMod = h('div', { className: 'ccx_mod ccx_modWide' },
				h('span', { className: 'ccx_mname' }, h('b', null, '交接信息 · 保活高级 · 诊断读数'), '通道 04 · AUX'),
				h('details', { className: 'ccx_details' },
					h('summary', null, '展开参数 · 可即时调整'),
					h('div', { className: 'ccx_detailsBody' },
						h('div', { className: 'ccx_subGroup' }, '交接信息 · HANDOFF'),
						h(Fader, {
							field: 'handoffTokens', label: '交接信息规模上限 · HANDOFF TOKENS', display: fmtTokens(valueOf('handoffTokens')) + ' tokens',
							min: 2, max: 60, step: 1, raw: Math.round(valueOf('handoffTokens') / 1000), disabled: !writable || busy, overridden: isOverride('handoffTokens'),
							onChange: function (v) { setField('handoffTokens', v * 1000) },
							exactValue: valueOf('handoffTokens'),
							onExactChange: function (v) { setField('handoffTokens', v) }
						}),
						h(Fader, {
							field: 'handoffActions', label: '最近动作条数 · HANDOFF ACTIONS', display: String(valueOf('handoffActions')) + ' 条',
							min: 1, max: 30, step: 1, raw: valueOf('handoffActions'), disabled: !writable || busy, overridden: isOverride('handoffActions'),
							onChange: function (v) { setField('handoffActions', v) },
							exactValue: valueOf('handoffActions'),
							onExactChange: function (v) { setField('handoffActions', v) }
						}),
						h(Fader, {
							field: 'handoffFiles', label: '文件工作集条数 · HANDOFF FILES', display: String(valueOf('handoffFiles')) + ' 条',
							min: 1, max: 30, step: 1, raw: valueOf('handoffFiles'), disabled: !writable || busy, overridden: isOverride('handoffFiles'),
							onChange: function (v) { setField('handoffFiles', v) },
							exactValue: valueOf('handoffFiles'),
							onExactChange: function (v) { setField('handoffFiles', v) }
						}),
						h('div', { className: 'ccx_subGroup' }, '保活高级 · KEEPALIVE'),
						h(Fader, {
							field: 'keepaliveAfterMs', label: '首次保活延迟 · KEEPALIVE AFTER', display: fmtDurationShort(keepaliveAfterMs),
							min: 10, max: 120, step: 2, raw: Math.round(keepaliveAfterMs / 60000), disabled: !writable || busy, overridden: isOverride('keepaliveAfterMs'),
							onChange: function (v) { setField('keepaliveAfterMs', v * 60000) },
							exactValue: keepaliveAfterMs,
							onExactChange: function (v) { setField('keepaliveAfterMs', v) }
						}),
						h(Fader, {
							field: 'idleKeepaliveBudget', label: '最多保活次数 · IDLE BUDGET', display: String(keepaliveBudget) + ' 次',
							min: 0, max: 24, step: 1, raw: keepaliveBudget, disabled: !writable || busy, overridden: isOverride('idleKeepaliveBudget'),
							onChange: function (v) { setField('idleKeepaliveBudget', v) },
							exactValue: keepaliveBudget,
							onExactChange: function (v) { setField('idleKeepaliveBudget', v) }
						}),
						h(Fader, {
							field: 'minCacheReadTokens', label: '最小缓存前缀 · MIN PREFIX', display: fmtTokens(valueOf('minCacheReadTokens')) + ' tokens',
							min: 0, max: 200, step: 5, raw: Math.round(valueOf('minCacheReadTokens') / 1000), disabled: !writable || busy, overridden: isOverride('minCacheReadTokens'),
							onChange: function (v) { setField('minCacheReadTokens', v * 1000) },
							exactValue: valueOf('minCacheReadTokens'),
							onExactChange: function (v) { setField('minCacheReadTokens', v) }
						}),
						h(Fader, {
							field: 'maxConsecutiveFailures', label: '连续失败上限 · MAX FAILURES', display: String(valueOf('maxConsecutiveFailures')) + ' 次',
							min: 1, max: 20, step: 1, raw: valueOf('maxConsecutiveFailures'), disabled: !writable || busy, overridden: isOverride('maxConsecutiveFailures'),
							onChange: function (v) { setField('maxConsecutiveFailures', v) },
							exactValue: valueOf('maxConsecutiveFailures'),
							onExactChange: function (v) { setField('maxConsecutiveFailures', v) }
						}),
						h('div', { className: 'ccx_subGroup' }, '后台节奏与校准 · PACING（纯后台 · 对模型零暴露）'),
						h('div', { className: 'ccx_miniField' },
							h('div', { className: 'ccx_rowline' },
								h('span', null, '实报校准估算 · CALIBRATE ESTIMATE', isOverride('calibrateEstimate') ? h('span', { className: 'ccx_overTag' }, '已覆盖') : null, h('small', null, '仅在后台用 provider 实报偏差校准本地中文估算，模型不可见')),
								h('button', { type: 'button', id: 'ccx-calibrateEstimate', className: swClass(valueOf('calibrateEstimate')), role: 'switch', 'aria-checked': valueOf('calibrateEstimate') ? 'true' : 'false', disabled: !writable || busy, onClick: function () { setField('calibrateEstimate', !valueOf('calibrateEstimate')) } }, valueOf('calibrateEstimate') ? '开启 · ON AIR' : '关闭 · OFF')
							)
						),
						h('div', { className: 'ccx_miniField' },
							h('div', { className: 'ccx_rowline' },
								h('span', null, '前缀后净增水位 · BODY AFTER PREFIX', isOverride('bodyAfterPrefix') ? h('span', { className: 'ccx_overTag' }, '已覆盖') : null, h('small', null, '按首轮实测前缀之后的净增长计算阈值，避免大工具表早衰换窗')),
								h('button', { type: 'button', id: 'ccx-bodyAfterPrefix', className: swClass(valueOf('bodyAfterPrefix')), role: 'switch', 'aria-checked': valueOf('bodyAfterPrefix') ? 'true' : 'false', disabled: !writable || busy, onClick: function () { setField('bodyAfterPrefix', !valueOf('bodyAfterPrefix')) } }, valueOf('bodyAfterPrefix') ? '开启 · ON AIR' : '关闭 · OFF')
							)
						),
						h('div', { className: 'ccx_miniField' },
							h('div', { className: 'ccx_rowline' },
								h('span', null, '回合尾空闲整理 · POST TURN SWITCH', isOverride('postTurnSwitch') ? h('span', { className: 'ccx_overTag' }, '已覆盖') : null, h('small', null, '一轮自然结束回到空闲且账本就绪时静默换窗，不在干活半路打断')),
								h('button', { type: 'button', id: 'ccx-postTurnSwitch', className: swClass(valueOf('postTurnSwitch')), role: 'switch', 'aria-checked': valueOf('postTurnSwitch') ? 'true' : 'false', disabled: !writable || busy, onClick: function () { setField('postTurnSwitch', !valueOf('postTurnSwitch')) } }, valueOf('postTurnSwitch') ? '开启 · ON AIR' : '关闭 · OFF')
							)
						),
						h(Fader, {
							field: 'postTurnRatio', label: '回合尾水位 · POST TURN RATIO', display: fmtRatioNum(valueOf('postTurnRatio')) + '%',
							min: 10, max: 95, step: 1, raw: fmtRatioNum(valueOf('postTurnRatio')), disabled: !writable || busy || !valueOf('postTurnSwitch'), overridden: isOverride('postTurnRatio'),
							onChange: function (v) { setField('postTurnRatio', v / 100) },
							exactValue: valueOf('postTurnRatio'), exactScale: 100, exactInteger: false,
							onExactChange: function (v) { setField('postTurnRatio', v) }
						}),
						h(Fader, {
							field: 'hardBufferRatio', label: '隐式强收口水位 · HARD BUFFER RATIO', display: valueOf('hardBufferRatio') <= 0 ? '关闭' : fmtRatioNum(valueOf('hardBufferRatio')) + '%',
							min: 0, max: 99, step: 1, raw: fmtRatioNum(valueOf('hardBufferRatio')), disabled: !writable || busy, overridden: isOverride('hardBufferRatio'),
							onChange: function (v) { setField('hardBufferRatio', v / 100) },
							exactValue: valueOf('hardBufferRatio'), exactScale: 100, exactInteger: false,
							onExactChange: function (v) { setField('hardBufferRatio', v) }
						}),
						h('div', { className: 'ccx_subGroup' }, '诊断读数 · DIAGNOSTICS'),
						h('div', { className: 'ccx_miniField' },
							h('div', { className: 'ccx_rowline' },
								h('span', null, '诊断读数 · BUDGET CONTEXT', isOverride('budgetContext') ? h('span', { className: 'ccx_overTag' }, '已覆盖') : null, h('small', null, '仅输出宿主遥测日志（含缓存冷热与断链归因），绝不注入模型；默认关闭')),
								h('button', { type: 'button', id: 'ccx-budgetContext', className: swClass(valueOf('budgetContext')), role: 'switch', 'aria-checked': valueOf('budgetContext') ? 'true' : 'false', disabled: !writable || busy, onClick: function () { setField('budgetContext', !valueOf('budgetContext')) } }, valueOf('budgetContext') ? '开启 · ON AIR' : '关闭 · OFF')
							)
						),
						h(Fader, {
							field: 'budgetRefreshMs', label: '读数节流间隔 · REFRESH', display: valueOf('budgetRefreshMs') <= 0 ? '每步都发' : fmtDuration(valueOf('budgetRefreshMs')),
							min: 0, max: 120, step: 5, raw: Math.round(valueOf('budgetRefreshMs') / 60000), disabled: !writable || busy || !valueOf('budgetContext'), overridden: isOverride('budgetRefreshMs'),
							onChange: function (v) { setField('budgetRefreshMs', v * 60000) },
							exactValue: valueOf('budgetRefreshMs'),
							onExactChange: function (v) { setField('budgetRefreshMs', v) }
						})
					)
				)
			)

			// 工作时机时间线：只讲清哪一步提醒、哪一步执行；不列读数，点节点可定位到对应设置。
			var flowNodes = [
				{ no: '01', name: '达到阈值', en: 'THRESHOLD', who: '代码', tone: 'code', point: '提醒点', pointTone: 'remind', detail: '用量 ≥ 阈值：阈值 = min(窗口 × 阈值比例, 窗口 − 输出上限 − 阈值余量)。到这一点即触发提醒流程。', target: 'ccx-thresholdRatio' },
				{ no: '02', name: '到点这一步', en: 'YIELD', who: '代码', tone: 'code', detail: '先让出这一步：不压缩，提醒在下一步开头注入。', target: 'ccx-auto' },
				{ no: '03', name: '下一步开头', en: 'REMIND', who: '代码 · 提醒', tone: 'remind', detail: '注入提醒：到点提醒提示词；账本没新增时每步重发。', target: 'ccx-reminderPrompt' },
				{ no: '04', name: '模型收到提醒', en: 'LEDGER', who: '模型', tone: 'model', detail: '模型先调用 ledger_append：把任务 id、已完成的事、下一步与完成条件写进账本；需要记几条就调几次。还没开始记账时，每一步都会再收到同一张提醒。', target: 'ccx-ledgerTailSteps' },
				{ no: '05', name: '记完账之后', en: 'NEW CONTEXT', who: '模型 · 命令', tone: 'model', detail: '模型调用 new_context；代码在执行命令时校验账本，写够了才放行。', target: 'ccx-newContextCooldownSteps' },
				{ no: '06', name: '命令通过后的下一步', en: 'RESET', who: '代码 · 执行', tone: 'exec', detail: '代码整窗换窗：把整段历史换成一条交接信息；新窗口重新计数。', target: 'ccx-handoffTokens' }
			]
			// 单条轨道线上排浮标：偶数号节点标签在上、奇数号在下，错开避让；浮标即节点编号。
			var flowRow = h('div', { className: 'ccx_tlScroll' },
				h('div', { className: 'ccx_tl' },
					h('i', { className: 'ccx_tlRail', 'aria-hidden': true }),
					flowNodes.map(function (node, idx) {
						var label = h('span', { className: 'ccx_tlLabel ' + (idx % 2 === 0 ? 'ccx_tlUp' : 'ccx_tlDown'), key: 'label' },
							h('span', { key: 'meta', className: 'ccx_tlMeta' },
								h('em', { className: 'ccx_who ccx_who_' + node.tone }, node.who),
								node.point ? h('em', { className: 'ccx_point ccx_point_' + node.pointTone }, node.point) : null
							),
							h('b', { key: 'nm' }, node.name, h('em', null, node.en)),
							h('span', { key: 'note', className: 'ccx_tlNote' }, node.detail)
						)
						return h('button', { type: 'button', key: 'stop-' + node.no, className: 'ccx_tlStop', title: '定位到对应设置', onClick: function () { jumpToSetting(node.target) } },
							h('span', { className: 'ccx_tlBuoy' + (node.point ? ' ccx_tlBuoyRemind' : '') }, node.no),
							label
						)
					})
				)
			)
			var timeline = h('div', { className: 'ccx_time' },
				h('div', { className: 'ccx_timeHead' },
					h('span', { className: 'ccx_timeTitle' }, '工作时机 · WORK TIMELINE'),
					h('span', { className: 'ccx_timeHint' }, '哪一步提醒、哪一步执行，从左到右；点节点定位到对应设置')
				),
				flowRow,
				h('div', { className: 'ccx_overflow' },
					h('span', { className: 'ccx_overflowTag' },
						h('em', { className: 'ccx_point ccx_point_auto' }, '溢出自动点'),
						h('b', null, '上下文溢出'),
						h('i', { className: 'ccx_overflowEn' }, 'OVERFLOW')
					),
					h('span', { className: 'ccx_overflowNote' }, '窗口装不下时，代码直接整窗换窗：不发提醒，不等模型记账，也不等 new_context 命令。模型收到提醒后若不记账也不换窗，压力路径不再自动压，直到走到这里才兜底。')
				)
			)
			var warnNote = keepaliveWarn ? h('div', { className: 'ccx_toast ccx_err', style: { marginTop: '10px' } }, '注意：当前设置下保活不会触发（间隔 ' + fmtDurationShort(keepaliveAfterMs) + ' ≥ TTL ' + fmtDurationShort(ttlMs) + '，或预算为 0）。') : null

			var savebar = h('div', { className: 'ccx_save' },
				h('span', { className: 'ccx_state' }, editKeys.length > 0 ? ('已修改 ' + editKeys.length + ' 项 · 全局覆盖 · 点击保存后热生效') : overrideKeys.length > 0 ? ('已覆盖 ' + overrideKeys.length + ' 项 · 生效于全部预设') : '全部继承默认 · 未写覆盖'),
				h('button', { type: 'button', className: 'ccx_btn', disabled: busy || !writable || overrideKeys.length === 0, onClick: resetAll }, '恢复默认'),
				h('button', { type: 'button', className: 'ccx_btn ccx_solid', disabled: busy || !writable || editKeys.length === 0, onClick: save }, busy ? '保存中… · SAVING' : '保存并重载 ▶ · SAVE & RELOAD')
			)

			var unavailable = snap.status === 'unavailable'
				? h('div', { className: 'ccx_unavail' }, '配置命名空间尚未就绪：Host 需先加载带 volatile 字段的 compact-codex-client-anchor 行（重启 DSH 后生效）。当前快照状态：' + String(snap.status))
				: snap.status === 'loading'
					? h('div', { className: 'ccx_unavail' }, '正在连接 Host 设置表单…')
					: null
			var readonlyNote = ready && snap.writable === false ? h('div', { className: 'ccx_toast ccx_err' }, '当前设置文档是只读的（writable: false），保存不会写入。') : null

			return h('div', { className: 'ccx' },
				head, presets,
				h('div', { className: 'ccx_readouts' }, readoutRatio, readoutTtl, readoutFloor, readoutKeep),
				timeline,
				h('div', { className: 'ccx_console' }, preMod, coldMod, floorMod, keepMod, auxMod),
				unavailable, readonlyNote, warnNote,
				notice ? h('div', { className: 'ccx_toast ' + (notice.tone === 'ok' ? 'ccx_ok' : notice.tone === 'err' ? 'ccx_err' : '') }, notice.text) : null,
				savebar,
				h('div', { className: 'ccx_note' }, '配置挂在插件入口的 plugins.bundle.config（key = dsh-compact-codex） · 经官方 configForms 写入根行 compact-codex-client-anchor 的 volatile 字段 · 不改 profile 文件、不重建插件实例')
			)
		}

		/* ================= 激活 ================= */

		const inject = ['slots', 'uiConversation']

		function apply(ctx) {
			ctx.effect(function () {
				if (typeof document === 'undefined') return function () {}
				var tagId = 'dsh-compact-codex/handoff.css'
				if (document.querySelector('style[data-plugin-css=' + JSON.stringify(tagId) + ']') !== null) return function () {}
				var tag = document.createElement('style')
				tag.dataset.plugin = 'dsh-compact-codex'
				tag.dataset.pluginCss = tagId
				tag.textContent = CSS
				document.head.appendChild(tag)
				return function () { tag.remove() }
			}, 'dsh-compact-codex: styles')
			ctx.uiConversation.events.register(handoffDefinition)
			ctx.uiConversation.events.register(reminderDefinition)
			ctx.slots.inject('conversation.chat.node', function () {
				return ctx.slots.register({ name: 'conversation.chat.node', key: NODE_KIND }, HandoffView)
			})
			ctx.slots.inject('conversation.chat.node', function () {
				return ctx.slots.register({ name: 'conversation.chat.node', key: REMINDER_KIND }, ReminderView)
			})
			// 配置面板只在 configForms 服务在场时注册，不拖累交接卡在无设置服务的部署里激活。
			if (typeof ctx.inject === 'function') {
				ctx.inject(['slots', 'configForms'], function (scoped) {
					var configForms = scoped.configForms
					if (configForms === undefined || typeof configForms.get !== 'function') return
					var form = configForms.get(ANCHOR_ENTRY_ID)
					scoped.slots.inject('plugins.bundle.config', function () {
						return scoped.slots.register({ name: 'plugins.bundle.config', key: BUNDLE_KEY }, function BundleConfigSlot() {
							return h(ConfigPanel, { form: form })
						})
					})
				})
			}
		}

		exports.name = 'dsh-compact-codex'
		exports.inject = inject
		exports.apply = apply
		// 纯函数解析器仅给离线测试用；浏览器侧不读取。
		exports.__test = { handoffBody, firstRequestLine, parseHandoff, handoffReasonBadge, pickSection, parseRequestLines, parseActions, parseFiles, truncateReply, countRequestTrail, fmtDuration, fmtDurationShort, fmtTokens, fmtRatioNum, CFG_SPECS, CFG_DEFAULTS, validateClientEdits, ANCHOR_ENTRY_ID, BUNDLE_KEY, handoffDefinition, reminderKind, reminderCopy, reminderDefinition, REMINDER_KIND, REMINDER_SOURCE, jumpToSetting, CSS, HandoffView, ReminderView, Fader, ConfigPanel }
		return module.exports
	}
})
