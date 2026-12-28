import{d as p,bp as se,bq as ne,br as T,h as k,bK as D,bL as re,T as oe,bt as C,bM as P,bN as N,k as e,I as E,S as B,bo as Y,w as V,bw as ie,bv as le,ac as F,bO as ce}from"./index-CCSkGs-j.js";import{d as ue}from"./themes-B49p_3lR.js";import"./mcp-sdk-DOnPPz21.js";import"./zod-D3xb6SHI.js";const H=[{id:"pointer-glow",label:"Pointer glow",note:"a soft light follows your finger or cursor",code:`// Pointer glow — a soft accent light that follows the pointer.
export default function setup(ctx) {
  ctx.addStyle(\`
    body::after {
      content: '';
      position: fixed;
      inset: 0;
      z-index: 2147483000;
      pointer-events: none;
      background: radial-gradient(260px circle at var(--glow-x, 50%) var(--glow-y, 40%),
        color-mix(in srgb, var(--accent) 14%, transparent), transparent 70%);
      transition: opacity .4s;
    }
  \`);
  const move = (event) => {
    ctx.setVar('--glow-x', event.clientX + 'px');
    ctx.setVar('--glow-y', event.clientY + 'px');
  };
  window.addEventListener('pointermove', move, { passive: true, signal: ctx.signal });
  window.addEventListener('pointerdown', move, { passive: true, signal: ctx.signal });
}
`},{id:"starfield",label:"Starfield",note:"slow drifting stars behind the app",code:`// Starfield — a canvas of drifting stars behind the whole app.
export default function setup(ctx) {
  const canvas = document.createElement('canvas');
  canvas.setAttribute('aria-hidden', 'true');
  Object.assign(canvas.style, {
    position: 'fixed', inset: '0', width: '100%', height: '100%',
    zIndex: '-1', pointerEvents: 'none'
  });
  // Behind #app: body and the app shell must not paint over it.
  ctx.addStyle('html { background: var(--bg); } body, .app__shell, .app__main--flush { background: transparent; }');
  document.body.prepend(canvas);
  const g = canvas.getContext('2d');
  let stars = [];
  const resize = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = innerWidth * dpr;
    canvas.height = innerHeight * dpr;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    stars = Array.from({ length: Math.round(innerWidth * innerHeight / 9000) }, () => ({
      x: Math.random() * innerWidth, y: Math.random() * innerHeight,
      r: Math.random() * 1.2 + 0.2, v: Math.random() * 0.03 + 0.01
    }));
  };
  resize();
  window.addEventListener('resize', resize, { signal: ctx.signal });
  const color = getComputedStyle(ctx.root).getPropertyValue('--fg').trim() || '#fff';
  const draw = (dt) => {
    g.clearRect(0, 0, innerWidth, innerHeight);
    g.fillStyle = color;
    for (const s of stars) {
      s.y -= s.v * dt;
      if (s.y < 0) { s.y = innerHeight; s.x = Math.random() * innerWidth; }
      g.globalAlpha = 0.25 + s.r * 0.35;
      g.beginPath(); g.arc(s.x, s.y, s.r, 0, Math.PI * 2); g.fill();
    }
  };
  if (ctx.reducedMotion) draw(0);
  else ctx.onFrame((now, dt) => draw(dt));
  return () => canvas.remove();
}
`},{id:"page-transitions",label:"Page transitions",note:"each screen slides and fades in",code:`// Page transitions — animate the main view on every navigation.
export default function setup(ctx) {
  let first = true;
  ctx.onRoute(() => {
    if (first) { first = false; return; }
    if (ctx.reducedMotion) return;
    // Wait one frame so the new view is in the DOM.
    requestAnimationFrame(() => {
      const main = document.querySelector('.app__main');
      if (!main) return;
      main.animate([
        { opacity: 0, transform: 'translateY(10px) scale(.99)' },
        { opacity: 1, transform: 'none' }
      ], { duration: 260, easing: 'cubic-bezier(.16,.84,.44,1)' });
    });
  });
}
`},{id:"time-of-day",label:"Time-of-day accent",note:"the accent shifts from dawn to night",code:`// Time-of-day accent — warmer in the morning, cooler at night.
export default function setup(ctx) {
  const paint = () => {
    const h = new Date().getHours() + new Date().getMinutes() / 60;
    const hue = Math.round(30 + (h / 24) * 200); // 30 (dawn) → 230 (night)
    ctx.setVar('--accent', 'hsl(' + hue + ' 85% 68%)');
    ctx.setVar('--accent-soft', 'hsl(' + hue + ' 85% 68% / .16)');
  };
  paint();
  const timer = setInterval(paint, 60 * 1000);
  return () => clearInterval(timer);
}
`}],W=`// Theme script — runs in the app page after the theme is applied.
// ctx: theme, root, app, signal, reducedMotion, route,
//      addStyle(css), setVar(name, value), onRoute(fn), onFrame(fn), onMotionChange(fn)
// Return a function to clean up anything ctx does not track for you.
export default function setup(ctx) {
}
`,O={sharp:{"--r-sm":"2px","--r-md":"3px","--r-lg":"4px"},round:{"--r-sm":"10px","--r-md":"18px","--r-lg":"24px"}},R={serif:'ui-serif, "New York", Georgia, Cambria, "Times New Roman", serif',mono:"var(--font-mono)"},q=["--r-sm","--r-md","--r-lg","--font-sans"],$=new Set(Y.map(s=>s.name)),de=()=>({name:"My theme",base:"dark",vars:{},css:"",js:""});function J(s){const n=String(s||"").trim();return/^#[0-9a-f]{6}$/i.test(n)?n.toLowerCase():/^#[0-9a-f]{3}$/i.test(n)?("#"+n.slice(1).split("").map(t=>t+t).join("")).toLowerCase():null}function me(s){return Object.entries(s).filter(([n])=>!$.has(n)&&!q.includes(n)).map(([n,t])=>n+": "+t+";").join(`
`)}function he(s){const n={};let t=0;for(const u of s.split(/;|\n/)){const c=u.trim();if(!c)continue;const l=/^(--[A-Za-z0-9_-]+)\s*:\s*(.+)$/.exec(c);l&&!/[{}<>]/.test(l[2])?n[l[1]]=l[2].trim():t+=1}return{vars:n,bad:t}}function U(s){return s["--r-md"]===O.sharp["--r-md"]?"sharp":s["--r-md"]===O.round["--r-md"]?"round":s["--r-md"]?"custom":"default"}function K(s){const n=s["--font-sans"];return n?n===R.mono?"mono":n===R.serif?"serif":"custom":"system"}function M({name:s,label:n,value:t,options:u,onChange:c}){return e("div",{class:"row"},e("span",{class:"label"},n),e("div",{class:"seg",role:"radiogroup","aria-label":n},u.map(([l,x])=>e("label",{key:l,class:"seg__item"+(t===l?" seg__item--on":"")},e("input",{type:"radio",name:s,value:l,checked:t===l,onChange:()=>c(l)}),e("span",{class:"seg__pill"},x)))))}function pe({token:s,value:n,onChange:t}){const u=J(n)||J(s.value)||"#000000",c="theme-token-"+s.name.slice(2);return e("div",{class:"theme-color"},e("input",{type:"color",class:"theme-color__swatch",value:u,"aria-label":s.label+" colour picker",onInput:l=>t(l.currentTarget.value)}),e("label",{class:"theme-color__label",for:c},e("span",null,s.label),e("code",null,s.name)),e("input",{id:c,class:"input theme-color__value",value:n||"",placeholder:s.value,autocapitalize:"off",spellcheck:!1,onInput:l=>t(l.currentTarget.value)}),n?e("button",{type:"button",class:"btn btn--ghost theme-color__reset","aria-label":"Reset "+s.label,onClick:()=>t("")},e(E,{name:"close",size:15})):null)}function ye({id:s="",from:n=""}){const[t,u]=p(null),[c,l]=p(""),[x,j]=p(""),[S,G]=p(0),[b,m]=p({text:"",kind:""}),[w,f]=p(!1),h=!s,X=se.value.active||ne,y=!h&&X===s,I=T.value&&T.value.themeId===s?T.value:null;k(()=>{let a=!1;async function r(){let o;try{if(s){const i=await D(s);o={name:i.name,base:i.base,vars:i.vars||{},css:i.css||"",js:i.js||""}}else if(n){const d=re(n)||await D(n);o={name:d.name+" copy",base:d.base,vars:{...d.vars||{}},css:d.css||"",js:d.js||""}}else o=de()}catch(i){a||m({text:"Could not load the theme: "+i.message,kind:"error"});return}a||(u(o),l(s?JSON.stringify(o):""),j(me(o.vars)))}return r(),()=>{a=!0}},[s,n]);const v=oe(()=>!!t&&JSON.stringify(t)!==c,[t,c]);if(k(()=>{if(!t||C)return;if(!v&&y){P();return}const a=setTimeout(()=>N({id:s||"draft",name:t.name,base:t.base,vars:t.vars,css:t.css}),120);return()=>clearTimeout(a)},[t&&t.base,t&&t.vars,t&&t.css,v,y]),k(()=>()=>P(),[]),!t)return e(B,null,e("div",{class:"view-head"},e("a",{href:"#/settings/themes",class:"view-back","aria-label":"Back to themes"},e(E,{name:"back",size:20})),e("h2",{class:"view-title"},"Theme")),e("p",{class:"status hint","data-state":b.kind,"aria-live":"polite"},b.text||"Loading…"));const g=a=>u(r=>({...r,...a})),_=a=>u(r=>({...r,vars:a({...r.vars})})),z=(a,r)=>_(o=>(r&&r.trim()?o[a]=r.trim():delete o[a],o));function Z(a){_(r=>{for(const o of["--r-sm","--r-md","--r-lg"])delete r[o];return Object.assign(r,O[a]||{})})}function Q(a){z("--font-sans",R[a]||"")}function ee(a){j(a);const r=he(a);G(r.bad),_(o=>{for(const i of Object.keys(o))!$.has(i)&&!q.includes(i)&&delete o[i];return Object.assign(o,r.vars)})}async function te(a){const r=a==="template"?{code:W}:H.find(o=>o.id===a);r&&(t.js.trim()&&!await V("Replace script","Replace the current script with this example?")||g({js:r.code}))}async function A({use:a=!1}={}){if(!t.name.trim()){m({text:"Give the theme a name.",kind:"error"});return}f(!0),m({text:"Saving…",kind:"busy"});let r;try{r=await ie(s,t)}catch(i){m({text:"Save failed: "+i.message,kind:"error"}),f(!1);return}l(JSON.stringify(t));const{theme:o}=r;try{const i=a?await le(o.id):r.refreshed,d=a||y;m({text:i?d?"Saved and in use.":"Saved.":"Saved. Could not refresh themes. Reload to see changes.",kind:"success"}),!d&&!C&&N({id:o.id,name:t.name,base:t.base,vars:t.vars,css:t.css})}catch(i){m({text:"Saved, but could not apply the theme: "+i.message,kind:"error"})}h&&F("settings/themes/"+encodeURIComponent(o.id)),f(!1)}async function ae(){if(await V("Delete theme",'Delete the theme "'+t.name+'"?')){f(!0);try{await ce(s),F("settings/themes")}catch(a){m({text:"Delete failed: "+a.message,kind:"error"}),f(!1)}}}const L=new Blob([t.js]).size;return e(B,null,e("div",{class:"view-head"},e("a",{href:"#/settings/themes",class:"view-back","aria-label":"Back to themes"},e(E,{name:"back",size:20})),e("h2",{class:"view-title"},h?"New theme":t.name||"Theme")),e("section",{class:"settings-theme-edit"},e("p",{class:"hint hint--compact"},C?"Safe mode is on, so this page does not preview the theme.":"The app around you previews the colours and CSS as you type. The script runs when the theme is saved and in use."),e("div",{class:"group"},e("div",{class:"group__title"},"Theme"),e("div",{class:"row"},e("label",{class:"label",for:"theme-name"},"Name"),e("input",{id:"theme-name",class:"input",value:t.name,maxLength:60,onInput:a=>g({name:a.currentTarget.value})})),e(M,{name:"theme-base",label:"Base",value:t.base,options:[["dark","Dark"],["light","Light"]],onChange:a=>g({base:a})}),e(M,{name:"theme-radius",label:"Corners",value:U(t.vars),options:[["sharp","Sharp"],["default","Default"],["round","Round"]].concat(U(t.vars)==="custom"?[["custom","Custom"]]:[]),onChange:Z}),e(M,{name:"theme-font",label:"Type",value:K(t.vars),options:[["system","System"],["serif","Serif"],["mono","Mono"]].concat(K(t.vars)==="custom"?[["custom","Custom"]]:[]),onChange:Q})),e("div",{class:"group"},e("div",{class:"group__title"},"Colours",e("span",{class:"group__title-note"},"empty = default")),e("div",{class:"theme-colors"},Y.map(a=>e(pe,{key:a.name,token:a,value:t.vars[a.name]||"",onChange:r=>z(a.name,r)}))),e("div",{class:"row"},e("label",{class:"label",for:"theme-other"},"More tokens"),e("textarea",{id:"theme-other",class:"input theme-code",rows:4,value:x,spellcheck:!1,autocapitalize:"off",placeholder:`--accent-soft: rgba(110, 168, 254, .16);
--shadow-md: 0 4px 16px rgba(0,0,0,.35);`,onInput:a=>ee(a.currentTarget.value)}),e("p",{class:"hint hint--compact"+(S?" theme-warn":"")},S?S+' line(s) are not "--name: value" and are ignored.':'Any design token from base.css, one "--name: value;" per line. Soft tints and press shades follow the main colours unless set here.'))),e("div",{class:"group"},e("div",{class:"group__title"},"CSS"),e("div",{class:"row"},e("textarea",{class:"input theme-code",rows:8,value:t.css,spellcheck:!1,autocapitalize:"off","aria-label":"Theme CSS",placeholder:`.chat-view__bubble { backdrop-filter: blur(8px); }
@keyframes pulse { … }`,onInput:a=>g({css:a.currentTarget.value})}),e("p",{class:"hint hint--compact"},"Loaded after the app styles. Use it for anything tokens cannot reach: backgrounds, keyframes, per-component tweaks."))),e("div",{class:"group"},e("div",{class:"group__title"},"JavaScript",e("span",{class:"group__title-note"},L?Math.ceil(L/1024)+" KB":"optional")),I?e("p",{class:"status","data-state":"error",role:"alert"},"Script error: "+I.message):null,e("div",{class:"row"},e("label",{class:"label",for:"theme-example"},"Start from"),e("select",{id:"theme-example",class:"input",value:"",onChange:a=>{te(a.currentTarget.value),a.currentTarget.value=""}},e("option",{value:""},"Insert an example…"),e("option",{value:"template"},"Empty template"),H.map(a=>e("option",{key:a.id,value:a.id},a.label+" — "+a.note)))),e("div",{class:"row"},e("textarea",{class:"input theme-code theme-code--js",rows:14,value:t.js,spellcheck:!1,autocapitalize:"off","aria-label":"Theme JavaScript",placeholder:W,onInput:a=>g({js:a.currentTarget.value})}),e("p",{class:"hint hint--compact"},"An ES module: ",e("code",null,"export default function setup(ctx)"),". ctx gives you addStyle, setVar, onRoute, onFrame, signal and reducedMotion, and undoes them when the theme changes. Return a function to clean up anything else."),e("p",{class:"hint hint--compact theme-warn"},"The script runs inside mouaif with full access to your chats and settings. Only use code you wrote or trust."))),e("div",{class:"settings-theme-edit__bar"},e("button",{type:"button",class:"btn btn--primary",disabled:w||!v&&!h,onClick:()=>A()},"Save"),y?null:e("button",{type:"button",class:"btn",disabled:w,onClick:()=>A({use:!0})},v||h?"Save & use":"Use"),e("button",{type:"button",class:"btn",disabled:w,onClick:()=>ue(t)},"Export"),h?null:e("button",{type:"button",class:"btn btn--danger",disabled:w,onClick:ae},"Delete")),e("p",{class:"status settings-theme-edit__status","data-state":b.kind,"aria-live":"polite"},b.text||(v&&!h?"Unsaved changes.":""))))}export{ye as SettingsThemeEditView};
