import { useState } from 'react'
import { SELFIE_EXPIRED } from '../lib/attendance'

export function SelfieThumb({ url, deleted }: { url?: string; deleted?: boolean }) {
  const [open, setOpen] = useState(false)
  if (deleted) return <span className="thumb expired" title={SELFIE_EXPIRED}>{SELFIE_EXPIRED}</span>
  if (!url) return <span className="thumb empty">—</span>
  return (
    <>
      <button className="thumb" onClick={() => setOpen(true)} aria-label="ดูรูปเซลฟี">
        <img src={url} alt="" loading="lazy" />
      </button>
      {open && (
        <div className="lightbox" onClick={() => setOpen(false)} role="dialog">
          <img src={url} alt="รูปเซลฟี" />
        </div>
      )}
    </>
  )
}
