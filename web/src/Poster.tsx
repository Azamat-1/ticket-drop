import { CalendarDays, ChevronRight, MapPin } from 'lucide-react'
import { useId } from 'react'
import { shows, venue, type Show } from './model'

export function Artwork({ show }: { show: Show }) {
  const key = useId()
  if (show.id === 'neon') return <img className="art" src="/neon.webp" alt="" fetchPriority="high" />
  const isOrbit = show.id === 'orbit'
  return <svg aria-hidden="true" className="art" viewBox="0 0 600 600" preserveAspectRatio="xMidYMid slice">
    <defs>
      <linearGradient id={key} x1="0%" x2="80%" y1="100%" y2="0%">
        {(isOrbit
          ? ['#230249', '#a584ff', '#dbc7ff', '#462796', '#f5eaff', '#6330ff', '#e4ccef']
          : ['#7d161a', '#ee002e', '#ff993f', '#ff404b', '#ffecd4', '#ff4953', '#fc304a']
        ).map((tone, i) => <stop key={tone} offset={i / 6} stopColor={tone} />)}
      </linearGradient>
    </defs>
    <g stroke={'url(#' + key + ')'} fill="none">
      {isOrbit
        ? Array.from({ length: 56 }, (_, i) => <ellipse key={i} cx="299" cy="254" rx={119 + i * 2} ry="298"
          transform={'rotate(' + (i * 2.4 + 83) + ' 299 254)'} strokeWidth={1.6 + i * 0.028} />)
        : Array.from({ length: 96 }, (_, i) =>
          <path key={i} strokeWidth="2" d={
            'M -100 ' + (275 + i * 3.7) + ' C 110 ' + (i * 8 - 410) + ' 178 ' + (900 - i * 3.8) +
            ' 310 ' + (235 + i * 0.8) + ' S 557 ' + (i * 10 - 180) + ' 740 ' + (350 + i)
          } />)}
    </g>
  </svg>
}

export function Poster({ show, select, locked }: { show: Show; locked: boolean; select: (show: Show) => void }) {
  return <section className="poster">
    <div key={show.id} className={'cover ' + show.id}>
      <Artwork show={show} />
      <span className="genre">{show.style}</span>
      <div className="cover-info">
        <h1 tabIndex={-1}>{show.name}</h1>
        {show.id === 'neon' && <h3>Хацунэ Мику</h3>}
        <p><CalendarDays size={18} />Сб, {show.date} 2027 <i /> {show.time}</p>
        <p><MapPin size={18} />{venue}</p>
      </div>
    </div>
    <nav className="lineup" aria-label="Афиша концертов">
      {shows.filter(item => item !== show).map(item =>
        <button className="other" disabled={locked} key={item.id} onClick={() => select(item)} aria-label={'Выбрать концерт ' + item.name}>
          <span className={'thumb ' + item.id}><Artwork show={item} /></span>
          <span><b>{item.name}</b><small>{item.date}</small></span>
          <ChevronRight size={17} />
        </button>)}
    </nav>
  </section>
}
