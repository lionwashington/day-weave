// Bounded public sources; no credentials, arbitrary URLs, redirect following,
// addresses, raw private documents or write actions. Fail each source independently.
const ticker=/^[A-Z0-9^][A-Z0-9.^=-]{0,14}$/,cityName=/^[\p{L}][\p{L} .'-]{0,46}$/u
async function read(url){
 const r=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(8500),headers:{'user-agent':'Mozilla/5.0 (compatible; DailyBrief/1.0)'}})
 if(!r.ok)throw Error('source_unavailable')
 const bytes=[];let size=0
 for await(const chunk of r.body){size+=chunk.length;if(size>768*1024)throw Error('response_limit');bytes.push(chunk)}
 return Buffer.concat(bytes).toString('utf8')
}
function rss(s){
 if(!/<rss\b/i.test(s)||/<!ENTITY|<!DOCTYPE/i.test(s))throw Error('invalid_feed')
 const field=(item,key)=>(item.match(new RegExp('<'+key+'(?: [^>]+)?>([\\s\\S]*?)</'+key+'>','i'))?.[1]||'').replace(/^<!\[CDATA\[|\]\]>$/g,'').replace(/&amp;/g,'&').trim()
 const items=[...s.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)].slice(0,6).map(([,item])=>({title:field(item,'title').slice(0,220),link:field(item,'link'),published:field(item,'pubDate')})).filter(x=>x.title&&/^https:\/\//.test(x.link)&&Number.isFinite(Date.parse(x.published)))
 if(!items.length)throw Error('empty_feed')
 return items
}
const number=Number.isFinite
export async function publicLookup(a,request=read){
 if(a.section==='weather'){
  if(!cityName.test(a.city||'')||(a.region&&!/^[A-Z]{2}$/.test(a.region)))throw Error('public_city_required')
  const qs=new URLSearchParams({name:a.city,count:'5',language:'en',...(a.region?{countryCode:a.region}:{})})
  const g=JSON.parse(await request('https://geocoding-api.open-meteo.com/v1/search?'+qs)).results?.find(x=>(!a.region||x.country_code===a.region)&&number(x.latitude)&&number(x.longitude))
  if(!g)throw Error('city_not_found')
  const url='https://api.open-meteo.com/v1/forecast?'+new URLSearchParams({latitude:String(g.latitude),longitude:String(g.longitude),timezone:'auto',forecast_days:'1',daily:'temperature_2m_min,temperature_2m_max,precipitation_probability_max,wind_speed_10m_max,weather_code'})
  const d=JSON.parse(await request(url)).daily
  if(!d?.time?.[0]||!number(d.temperature_2m_min?.[0])||!number(d.temperature_2m_max?.[0]))throw Error('incomplete_forecast')
  return {city:g.name,region:g.country_code,date:d.time[0],min_c:d.temperature_2m_min[0],max_c:d.temperature_2m_max[0],rain_pct:d.precipitation_probability_max?.[0],wind_kmh:d.wind_speed_10m_max?.[0],wmo_code:d.weather_code?.[0],source:url}
 }
 if(a.section==='quotes'){
  if(!Array.isArray(a.symbols)||!a.symbols.length||a.symbols.length>8||!a.symbols.every(x=>typeof x==='string'&&ticker.test(x)))throw Error('public_symbols_required')
  return Promise.all([...new Set(a.symbols)].map(async symbol=>{try{
   const url='https://query1.finance.yahoo.com/v8/finance/chart/'+encodeURIComponent(symbol)+'?range=5d&interval=1d'
   const q=JSON.parse(await request(url)).chart.result[0],bars=q.timestamp.map((t,i)=>({t,c:q.indicators.quote[0].close[i]})).filter(x=>number(x.c)&&number(x.t))
   if(bars.length<2||bars.at(-2).c<=0)throw Error()
   const last=bars.at(-1);return {symbol,currency:q.meta.currency,as_of:new Date(last.t*1000).toISOString(),last_bar:last.c,change_pct:+((last.c/bars.at(-2).c-1)*100).toFixed(2),source:url}
  }catch{return {symbol,unavailable:true}}}))
 }
 if(a.section==='news'){
  if(a.region&&!/^[A-Z]{2}$/.test(a.region))throw Error('invalid_region')
  const url=!a.region?'https://feeds.bbci.co.uk/news/world/rss.xml':a.region==='HK'?'https://www.info.gov.hk/gia/rss/general_en.xml':'https://news.google.com/rss?hl=en&gl='+a.region+'&ceid='+a.region+':en'
  return {source:url,items:rss(await request(url))}
 }
 throw Error('unknown_section')
}
