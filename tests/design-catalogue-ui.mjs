import {chromium} from 'playwright';
import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
const browser = await chromium.launch({headless:true, executablePath:process.env.CHROME_PATH});
try {
 const page=await browser.newPage({viewport:{width:1180,height:850}}), errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 await page.route('https://catalogue.test/**',async route=>{
  const path=new URL(route.request().url()).pathname;
  if(!['/docs/design/catalogue.html','/web/style.css','/build/web/presentation.js','/build/web/presentation-labels.js','/build/web/directory-label.js','/build/web/core.js','/web/core.js','/build/web/assets/react-host.js','/build/web/assets/react-host.css'].includes(path)) return route.abort();
  await route.fulfill({body:await readFile(new URL('..'+path,import.meta.url)),contentType:path.endsWith('.js')?'text/javascript':path.endsWith('.css')?'text/css':'text/html'});
 });
 await page.goto('https://catalogue.test/docs/design/catalogue.html');
 await page.locator('#react-library .card[data-path]').waitFor();
 const initiative = page.getByRole('region', {name:'事项工作区示例'});
 await initiative.locator('[data-initiative-id][aria-current=true]').waitFor();
 await initiative.getByRole('button', {name:'打开参考资料：归档/迁移后资料.md'}).waitFor();
 assert.equal(await initiative.locator('#initiative-title').getAttribute('aria-describedby'), 'initiative-save-state');
 assert.equal(await initiative.locator('#initiative-save-state').getAttribute('data-state'), 'failed');
 await page.locator('#states [data-state=recovered]').waitFor();
 const search=page.getByRole('region',{name:'搜索组件示例'});
 const query=search.getByRole('searchbox',{name:'关键词'});
 assert.equal(await query.inputValue(),'来源');
 const passage=search.locator('.search-passage');
 const snippet=await passage.textContent();
 await search.getByRole('button',{name:'展开片段',exact:true}).click();
 assert.ok((await passage.textContent()).includes(snippet));
 assert.notEqual(await passage.textContent(),snippet);
 await search.getByRole('button',{name:'收起片段',exact:true}).click();
 assert.equal(await passage.textContent(),snippet);
 await search.getByRole('button',{name:'加载中',exact:true}).click();
 assert.equal(await search.locator('.search-results').getAttribute('aria-busy'),'true');
 assert.equal(await query.inputValue(),'来源');
 await search.getByRole('button',{name:'部分结果',exact:true}).click();
 assert.equal(await search.getByRole('status').getAttribute('data-tone'),'warning');
 await search.getByRole('button',{name:'打开原文',exact:true}).click();
 assert.equal(await search.getByRole('status').textContent(),'来源已改变或不可读取，请刷新重试');
 await search.getByRole('button',{name:'失败',exact:true}).click();
 assert.equal(await search.getByRole('status').getAttribute('data-tone'),'error');
 await search.getByRole('button',{name:'就绪',exact:true}).click();
 await search.getByRole('button',{name:'事项',exact:true}).click();
 assert.equal(await search.getByRole('status').textContent(),'没有匹配的内容');
 await search.getByRole('button',{name:'笔记',exact:true}).click();
 const action=page.locator('[data-entity-id="catalogue-action"]');
 assert.equal(await action.getAttribute('aria-current'),'true');
 for(const label of ['等待中','已逾期','等待：等待对方确认']) assert.ok((await action.textContent()).includes(label));
 assert.equal(await page.getByRole('region',{name:'行动来源示例'}).locator('blockquote').textContent(),'- [ ] 核对 **原始研究资料**\n  再确认具体行动。');
 assert.match(await page.getByRole('region',{name:'行动历史示例'}).textContent(),/创建行动/);
 const home=page.locator('#react-library .home #items');
 assert.equal(await home.evaluate(node=>getComputedStyle(node).display),'grid');
 assert.equal(await home.locator('.plan-day').textContent(),'2026-12-21');
 assert.deepEqual(await home.locator('section > h2').allTextContents().then(labels=>labels.slice(0,4)),['优先处理','待安排','昨天未完成','更早未完成']);
 assert.equal(await home.getByRole('region',{name:'更早未完成'}).locator('time').innerText(),'计划于 2026-12-18');
 const reading=home.getByRole('button',{name:'继续阅读：保留原文身份并继续阅读',exact:true});
 assert.equal(await reading.count(),2);
 const paths=await reading.evaluateAll(nodes=>nodes.map(node=>document.getElementById(node.getAttribute('aria-describedby')).textContent));
 assert.equal(new Set(paths).size,2);
 assert.deepEqual(await home.locator('.recent-reading summary').evaluateAll(nodes=>nodes.map(node=>document.getElementById(node.getAttribute('aria-describedby')).textContent)),paths);
 const input=page.locator('#fields input').first();
 assert.equal(await input.evaluate(n=>n.getBoundingClientRect().height),40);
 assert.equal(await input.evaluate(n=>n.parentElement.getBoundingClientRect().height),44);
 await input.evaluate(n=>n.blur());
 await page.locator('.ui-field-target').first().click({position:{x:1,y:1}});
 assert.ok(await input.evaluate(n=>document.activeElement===n));
 const ratios=await page.evaluate(()=>{
  const css=getComputedStyle(document.documentElement);
  const luminance=hex=>{const c=hex.trim().slice(1).match(/../g).map(v=>parseInt(v,16)/255).map(c=>c<=.04045?c/12.92:((c+.055)/1.055)**2.4);return .2126*c[0]+.7152*c[1]+.0722*c[2];};
  const ratio=(a,b)=>{const [x,y]=[luminance(css.getPropertyValue('--'+a)),luminance(css.getPropertyValue('--'+b))].sort((a,b)=>b-a);return (x+.05)/(y+.05);};
  return Object.fromEntries(['text','muted','accent','success','warning','danger','line','focus'].map(t=>[t,Math.min(...['surface','canvas','sidebar','selected','passage-selected','hover','pressed'].map(bg=>ratio(t,bg)))]));
 });
 for(const [token,ratio] of Object.entries(ratios))assert.ok(ratio>=(['line','focus'].includes(token)?3:4.5),`${token}: ${ratio}`);
 const selected=page.locator('#react-library .ui-row.selected').first();await selected.focus();await page.keyboard.press('Tab');await page.keyboard.press('Shift+Tab');
 assert.equal(await selected.evaluate(n=>getComputedStyle(n).outlineOffset),'-3px');
 const checkbox=page.locator('.ui-selection input').first();await checkbox.click();
 assert.equal(await checkbox.evaluate(n=>getComputedStyle(n.parentElement).outlineStyle),'none');
 await page.keyboard.press('Tab');await page.keyboard.press('Shift+Tab');
 assert.equal(await checkbox.evaluate(n=>getComputedStyle(n.parentElement).outlineStyle),'solid');
 assert.equal(await checkbox.evaluate(n=>getComputedStyle(n).outlineStyle),'none');
 await page.locator('#fields input').nth(1).click();
 assert.equal(await page.locator('#fields input').nth(1).getAttribute('aria-invalid'),'true');
 if(process.env.CATALOGUE_EVIDENCE) await page.screenshot({path:`${process.env.CATALOGUE_EVIDENCE}/invalid-focused.png`,fullPage:true});
 await page.getByRole('button',{name:'打开核对面板',exact:true}).click();
 await page.getByRole('button',{name:'关闭',exact:true}).click();
 assert.equal(await page.evaluate(()=>document.activeElement.textContent),'打开核对面板');
 await page.screenshot({path:process.env.CATALOGUE_EVIDENCE ? `${process.env.CATALOGUE_EVIDENCE}/catalogue-desktop.png` : 'docs/validation/issue31/catalogue-desktop.png',fullPage:true});
 await page.setViewportSize({width:393,height:852});
 await home.locator('.recent-reading summary').last().click();
 assert.equal(await home.evaluate(node=>node.scrollWidth<=node.clientWidth),true);
 await home.locator('.recent-reading summary').last().click();
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
 await page.screenshot({path:process.env.CATALOGUE_EVIDENCE ? `${process.env.CATALOGUE_EVIDENCE}/catalogue-393.png` : 'docs/validation/issue31/catalogue-393.png',fullPage:true});
 await page.emulateMedia({reducedMotion:'reduce'});
 assert.equal(await page.locator('#actions button').first().evaluate(n=>getComputedStyle(n).transitionDuration),'0s');
 const rgb = hex => 'rgb(' + hex.slice(1).match(/../g).map(value=>parseInt(value,16)).join(', ') + ')';
 for (const [label,hover,pressed] of [
  ['主要操作','--accent-hover','--accent-hover'],
  ['保存笔记','--hover','--pressed'],
 ]) {
  const button=page.locator('#react-library').getByRole('button',{name:label,exact:true}).first();
  await button.hover();
  const fill=async token=>button.evaluate((node,property)=>[
    getComputedStyle(node).backgroundColor,
    getComputedStyle(document.documentElement).getPropertyValue(property).trim(),
  ],token);
  const [hoverFill,hoverToken]=await fill(hover);
  assert.equal(hoverFill,rgb(hoverToken));
  await page.mouse.down();
  const [pressedFill,pressedToken]=await fill(pressed);
  await page.mouse.up();
  assert.equal(pressedFill,rgb(pressedToken));
 }
 assert.equal(errors.length,0,errors.join('\n'));
 console.log('Catalogue rendering, live tokens, contrast minima, dialog restoration, 393px and reduced motion passed',ratios);
} finally {await browser.close();}
