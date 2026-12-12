import React, {useState, useEffect, useRef} from 'react'
import {createRoot} from 'react-dom/client'
import {ArrowLeft,ArrowUpRight,Activity,Server,TrafficCone,Timer,FlaskConical,RotateCcw,ChartNoAxesCombined,Radio,ChevronRight, Terminal} from 'lucide-react'
import '@fontsource-variable/manrope'
import '@fontsource/bebas-neue'
import './ops.css'
import {MotionControl, StageLights} from '../src/Motion'

type Point = {at:number;rps:number;p95:number;fail:number;waiting:number}
type State = {grafana_port?:string;ready:boolean[];seen:number;trial:boolean;queue:boolean;waiting:number;active:number;slow:number;burst:number;lost:number;history:Point[]|null;events:{text:string;at:number}[]|null}
const fmt = new Intl.NumberFormat('ru-RU')
const clock = (at:number) => new Date(at).toLocaleTimeString('ru-RU',{hour12:false})
function Graph({points,kind,unit,title}:{points:Point[];kind:'rps'|'p95';unit:string;title:string}){
 const series=points.map(p=>p[kind]), max=Math.max(kind==='rps'?10:1, ...series)
 const color=kind==='rps'?'#c4ff47':'#8fccff'
 const d=series.map((v,i)=>(i?'L':'M')+(59-series.length+1+i)*10+' '+(91-86*v/max)).join(' ')
 const value=series.at(-1) ?? 0
 return <div className="graph"><div className="sub">{title}<span>пик {+maxObserved(series).toFixed(1)} {unit}</span></div>
 <strong style={{color}}>{kind==='rps'?value:value.toFixed(1)} <small>{unit}</small></strong>
 <svg viewBox="0 0 590 100" preserveAspectRatio="none" role="img" aria-label={title}>
  <defs><linearGradient id={kind} x1="0" y1="0" x2="0" y2="1"><stop stopColor={color} stopOpacity=".28"/><stop offset="100%" stopColor={color} stopOpacity="0"/></linearGradient></defs>
  {[6,34,62,90].map(y=><path key={y} d={'M0 '+y+' H590'} stroke="#393b3b" strokeDasharray="3 4"/>)}
  {d && <><path fill={'url(#'+kind+')'} d={d+' L590 100 H'+(60-series.length)*10+' Z'}/><path d={d} stroke={color} fill="none" strokeWidth="2.3" vectorEffect="non-scaling-stroke"/>
    <circle className="latest" cx="590" cy={91-86*value/max} r="4" fill={color}/></>}
 </svg>
 <div className="axis"><span>−60 с</span><span>−30 с</span><span>сейчас</span></div></div>
}
const maxObserved=(a:number[])=>Math.max(0,...a)
function Console(){
 const [s,set]=useState<State>(),[error,fail]=useState(''),[actionError,failAction]=useState(''),[busy,block]=useState(false)
 const active=useRef<AbortController | null>(null)
 const sending=useRef(false)
 async function poll(){
  if(active.current || sending.current || document.hidden)return
  const ctrl=new AbortController()
  active.current=ctrl
  const timeout=setTimeout(()=>ctrl.abort(),5000)
  try{
   const r=await fetch('/control/status',{signal:ctrl.signal,cache:'no-store'})
   if(!r.ok)throw Error()
   const next=await r.json()
   if(active.current===ctrl){set(next);fail('')}
  }catch{
   if(active.current===ctrl)fail('Нет связи со шлюзом. Проверяю повторно…')
  }finally{
   clearTimeout(timeout)
   if(active.current===ctrl)active.current=null
  }
 }
 function stopPoll(){
  active.current?.abort()
  active.current=null
 }
 useEffect(()=>{
  const visibility=()=>{if(document.hidden)stopPoll();else void poll()}
  document.addEventListener('visibilitychange',visibility)
  void poll()
  const timer=setInterval(poll,1000)
  return ()=>{clearInterval(timer);stopPoll();document.removeEventListener('visibilitychange',visibility)}
 },[])
 async function send(id:string){
  if(sending.current)return
  sending.current=true
  stopPoll()
  block(true);failAction('')
  try{
   const r=await fetch('/control/'+id,{method:'POST',headers:{'X-Ticket-Drop':'lab'},signal:AbortSignal.timeout(18000)})
   if(!r.ok)failAction('Шлюз отклонил команду. Проверьте состояние реплик.')
  }catch{failAction('Ответ на команду не получен. Сверьте состояние стенда перед повтором.')}
  finally{
   sending.current=false
   await poll()
   block(false)
  }
 }
 const points=s?.history||[], events=s?.events||[], seen=s?.seen||0
 const bad=points.reduce((n,x)=>n+x.fail,0)
 const grafana=new URL(location.href);grafana.port=s?.grafana_port||'3000';grafana.pathname='/d/ticketdrop';grafana.search=''
 const buttons=[
  {id:'burst',title:s?.burst?'Продажи идут · '+s.burst+' с':'Открыть продажи',hint:'60 запросов/с на 30 секунд',icon:Activity,disabled:!!s?.burst},
  {id:'stop',title:'Остановить API 01',hint:'Переключение на вторую реплику',icon:Server,disabled:!s?.ready.every(Boolean)},
  {id:'delay',title:s?.slow?'Замедление · '+s.slow+' с':'Замедлить ответы',hint:'Добавить 800 мс к запросам API',icon:Timer,disabled:!!s?.slow},
  {id:'release',title:s?.trial?'Идёт проверка релиза':'Выпустить rc.bad',hint:'Пропуск места и автооткат',icon:FlaskConical,disabled:s?.trial},
  {id:s?.queue?'queue-off':'queue-on',title:s?.queue?'Выключить очередь':'Включить очередь',hint:s?.queue?'Сразу отклонять избыток запросов':'До 8 секунд ожидания',icon:TrafficCone}
 ]
 return <div className="shell">
 <StageLights/>
 <header><a className="brand" href="/"><img src="/mark.svg" width="38" alt=""/>TICKET DROP</a><span className="env">LOCAL</span><nav><MotionControl/><a href="/"><ArrowLeft size={16}/>К билетам</a><a href={grafana.href} target="_blank" rel="noreferrer">Grafana<ArrowUpRight size={16}/></a></nav></header>
 <main>
 <div className="title"><div><h1>Центр управления</h1><p>Локальный стенд · Только тестовые данные</p></div><button className="restore" onClick={()=>send('restore')} disabled={busy||!!error||!s}><RotateCcw size={17}/>Восстановить</button></div>
 {(error||actionError)&&<div className="notice" role="alert">{error||actionError}</div>}
 <div className="layout"><div className="stack">
 <section className="panel"><div className="cap"><ChartNoAxesCombined/> Работа шлюза <span className={error?'tag warn':'tag'}><Radio size={14}/>{error?'Офлайн':'Обновление 1 с'}</span></div>
 <div className="graphs"><Graph points={points} kind="rps" unit="запр/с" title="Нагрузка"/><Graph points={points} kind="p95" unit="мс" title="Время ответа p95"/></div>
 <div className="counters">{[['Всего запросов',fmt.format(seen)],['Активно',(s?.active||0)+' / 12'],['В очереди',s?.waiting||0],['5xx за минуту',bad]].map(([label,n],i)=><div key={label}><span>{label}</span><b className={i===3&&bad?'warn':''}>{n}</b></div>)}</div></section>
 <section className="panel"><div className="cap"><Terminal/>Хронология <span className="num">Последние {Math.min(10,events.length)}</span></div>
 <div className="logs" role="log" aria-label="События стенда">{events.slice(0,10).map(({at,text},i)=><div key={at+'-'+text+'-'+events.slice(i+1).filter(e=>e.at===at&&e.text===text).length}><time>{clock(at)}</time><i className={/firing|Автооткат|95 из|остановлен,|нет связи/.test(text)?'orange':''}/><span>{text}</span></div>)}{!events.length&&<p>Ожидание событий…</p>}</div></section>
 </div>
 <aside className="stack"><section className="panel"><div className="cap"><Server/> Состояние API</div>
 <div className="reps">{[0,1].map(i=><div key={i}>API 0{i+1}<b className={s?.ready[i]&&!error?'':'warn'}>{!s||error?'—':s.ready[i]?'Готов':'Вне сети'}</b></div>)}
 <div>Очередь<b>{s?.queue?'Вкл':'Выкл'}</b></div></div></section>
 <section className="panel"><div className="cap"><FlaskConical/> Сценарии</div>
 <div className="buttons">{buttons.map(({id,title,hint,icon:Icon,disabled})=><button key={id} disabled={!s||!!error||busy||disabled} onClick={()=>send(id)}><Icon/><span><b>{title}</b><small>{hint}</small></span><ChevronRight size={16}/>
 {s && ((id==='burst' && s.burst>0) || (id==='delay' && s.slow>0)) &&
   <i className="time-left" aria-hidden="true" style={{transform:'scaleX('+(id==='burst'?s.burst/30:s.slow/90)+')'}}/>}
 </button>)}</div>
 <p className="tip">Запустите продажи и замедлите ответы. Наблюдайте за очередью и оповещениями. Возврат в штатный режим сохраняет все брони.</p>
 </section></aside></div>
 </main></div>
}
createRoot(document.getElementById('root')!).render(<React.StrictMode><Console/></React.StrictMode>)
