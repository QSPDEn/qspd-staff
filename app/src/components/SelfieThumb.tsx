import { useState } from 'react'

export function SelfieThumb({ url }: { url?: string }) {
  const [open, setOpen] = useState(false)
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
