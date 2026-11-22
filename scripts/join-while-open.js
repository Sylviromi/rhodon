(async()=>{const I=window.__TAURI__.core.invoke,L=(m)=>I('debug_log',{msg:m});const g=(i)=>document.getElementById(i),w=(t)=>new Promise(r=>setTimeout(r,t));
try{
await w(1500);
g('btn-vaults').click(); await w(300);
g('v-new').click(); await w(300);
L('welcome hidden='+g('welcome').hidden+' app hidden='+g('app').hidden+' modal hidden='+g('modal').hidden);
g('tab-join').click();
g('w-invite').value='@INV@';
g('w-invite').dispatchEvent(new Event('input')); await w(300);
g('w-path').value='@D@/main'; g('w-name').value='joined';
g('w-go').click(); await w(1500);
L('err='+g('w-err').textContent);
}catch(e){L('EXC '+e)}})();
