'use strict';
// 只测试本地夹具：启动真实、隔离的 <webview>，用 Xvfb 系统鼠标和键盘走宿主输入分派。
// 不使用 element.focus()、DOM 改字、guest.insertText() 或直接向指定 guest 发送键盘。
const { app, BrowserWindow, webContents, ipcMain, clipboard } = require('electron');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const scratch = mkdtempSync(path.join(tmpdir(),'ct-physical-input-')); app.setPath('userData',scratch);
const preload = path.resolve(__dirname,'../../src/webview-translate.js');
const guestUrl = pathToFileURL(path.resolve(__dirname,'../chat-media/page.html')).href;
const wait = ms=>new Promise(r=>setTimeout(r,ms));
let passes=0, win; const checks=(value,label)=>{assert.ok(value,label); console.log('ok '+(++passes)+' - '+label);};
const evaluate=(wc,code)=>wc.executeJavaScript(code);
async function until(fn,label){ const end=Date.now()+6000; do {const v=await fn().catch(()=>null);if(v)return v;await wait(50);}while(Date.now()<end);throw Error('等待超时：'+label); }
async function x(...args){ await execFile('xdotool',args.map(String),{timeout:5000}); }
async function center(wc,selector){return evaluate(wc,`(()=>{const b=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2,top:b.y,left:b.x};})()`);}
async function click(xPos,yPos){ const [wx,wy]=win.getPosition();await x('mousemove',Math.round(wx+xPos),Math.round(wy+yPos),'click',1);await wait(80); }
async function hostButton(id){const b=await center(win.webContents,'#'+id);await click(b.x,b.y);}
async function clickEditor(id,wc,selector){const v=await center(win.webContents,'#view-'+id);const b=await center(wc,selector);await click(v.left+b.x,v.top+b.y);}
const val=(wc,selector)=>evaluate(wc,`(()=>{const el=document.querySelector(${JSON.stringify(selector)});return el.value??el.innerText;})()`);
async function expectValue(wc,selector,expected,label){const ok=await until(async()=>await val(wc,selector)===expected,label);checks(ok,label);}
app.whenReady().then(async()=>{
  const translates=[]; ipcMain.handle('ct-translate:request',(_e,p)=>{translates.push(p.kind);return {ok:true,text:'Local translation'};});
  ipcMain.handle('ct-translate:settle',()=>({ok:true}));
  win=new BrowserWindow({width:960,height:680,x:15,y:15,frame:false,webPreferences:{webviewTag:true,contextIsolation:true,sandbox:true,nodeIntegration:false}});
  win.webContents.on('will-attach-webview',(e,p,params)=>{if(params.src!==guestUrl){e.preventDefault();return;}Object.assign(p,{preload,contextIsolation:true,sandbox:true,nodeIntegration:false,webSecurity:true});});
  await win.loadFile(path.join(__dirname,'host.html'));win.show();win.focus();
  const wc=async id=>webContents.fromId(await evaluate(win.webContents,`document.querySelector('#view-${id}').getWebContentsId()`));
  const one=await until(()=>wc('a'),'第一个网页账户'),two=await until(()=>wc('b'),'第二个网页账户');
  for(const guest of [one,two]) await until(()=>evaluate(guest,'!!document.getElementById("cloudtranslate-style") || !!document.querySelector(".ct-chat-divider") || [...document.styleSheets].some(s=>{try{return [...s.cssRules].some(r=>r.selectorText===\".ct-tr\")}catch{return false}})'),'生产翻译预加载与样式');
  checks(await evaluate(one,'typeof require==="undefined" && typeof process==="undefined"'),'与正式版一致：页面没有 Node 权限');
  await evaluate(one,'document.querySelector("#media-dialog").remove()');
  await clickEditor('a',one,'#chat-composer');await x('type','hello');await expectValue(one,'#chat-composer','hello','鼠标单击普通输入框后可逐键输入');
  await x('key','Left','BackSpace');await expectValue(one,'#chat-composer','helo','左右光标和退格不被翻译层劫持');
  clipboard.writeText('中文');await x('key','ctrl+v');await expectValue(one,'#chat-composer','hel中文o','系统粘贴在现有光标处插入中文');
  await hostButton('b');await clickEditor('b',two,'#caption');await x('type','gif');await expectValue(two,'#caption','gif','切到第二个网页账户后，系统键盘输入到 GIF 文案框');
  clipboard.writeText('动图');await x('key','ctrl+v');await expectValue(two,'#caption','gif动图','GIF 文案保留中英文混排');
  await hostButton('a');await clickEditor('a',one,'#chat-composer');await x('key','End');await x('type','!');await expectValue(one,'#chat-composer','hel中文o!','切回原账户仍可编辑且未丢草稿');
  checks((await val(two,'#caption'))==='gif动图','后台账户未收到前台按键');
  checks(translates.length===0,'正常打字、粘贴与切换均不触发翻译或发送');
  console.log('# pass '+passes+'\n# fail 0');
}).catch(e=>{console.error(e.stack);process.exitCode=1;console.log('# fail 1');}).finally(()=>{if(win&&!win.isDestroyed())win.destroy();app.exit(process.exitCode||0);});
app.on('quit',()=>{try{rmSync(scratch,{recursive:true,force:true});}catch{/* busy in Electron shutdown */}});
