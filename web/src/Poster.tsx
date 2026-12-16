import { CalendarDays, ChevronRight, MapPin } from 'lucide-react'
import { shows, venue, type Show } from './model'

export function Artwork({ show, thumbnail = false }: { show: Show; thumbnail?: boolean }) {
  const file = thumbnail ? show.thumb : show.art
  return <img className="art" alt="" src={'/' + file + '.webp'} fetchPriority={thumbnail ? 'auto' : 'high'} />
}

export function Poster({ show, select, locked }: { show: Show; locked: boolean; select: (show: Show) => void }) {
  return <section className="poster">
    <div key={show.id} className={'cover ' + show.id}>
      <Artwork show={show} />
      <span className="genre">{show.style}</span>
      <div className="cover-info">
        <h1 tabIndex={-1}>{show.name}</h1>
        {show.subtitle && <h3>{show.subtitle}</h3>}
        <p><CalendarDays size={18} />Сб, {show.date} 2027 <i /> {show.time}</p>
        <p><MapPin size={18} />{venue}</p>
      </div>
    </div>
    <nav className="lineup" aria-label="Афиша концертов">
      {shows.filter(item => item !== show).map(item =>
        <button className="other" disabled={locked} key={item.id} onClick={() => select(item)} aria-label={'Выбрать концерт ' + item.name}>
          <span className={'thumb ' + item.id}><Artwork show={item} thumbnail /></span>
          <span><b>{item.name}</b><small>{item.date}</small></span>
          <ChevronRight size={17} />
        </button>)}
    </nav>
  </section>
}
