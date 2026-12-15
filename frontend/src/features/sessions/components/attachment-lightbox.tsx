import { AttachmentTrigger } from '@/shared/ui/attachment'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@/shared/ui/dialog'

/**
 * An image's full-size view: a `Dialog` showing the filename and the image at
 * up to 70% of the viewport's height, optionally with the click target that
 * opens it.
 *
 * Two ways to use it. Given a `triggerLabel` it brings its own trigger — an
 * `AttachmentTrigger` overlaying the whole tile (so an action on the tile
 * stays independently clickable above it — see `attachment.tsx`'s z-20/z-10
 * split) — and keeps its own open state: the transcript's attachment tiles.
 * Given `open`/`onOpenChange` instead, and no label, the caller owns when it
 * shows and what opens it: the "Used in this session" panel, where a row of
 * any kind may be the thing that was clicked and one viewer serves the lot.
 * Base UI's dialog is uncontrolled while `open` is `undefined`, which is what
 * makes the first way work without a state hook of its own.
 */
export function AttachmentLightbox({
  filename,
  src,
  triggerLabel,
  open,
  onOpenChange,
}: {
  filename: string
  src: string
  triggerLabel?: string
  open?: boolean
  onOpenChange?: (open: boolean) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {triggerLabel !== undefined && (
        <DialogTrigger render={<AttachmentTrigger aria-label={triggerLabel} />} />
      )}
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{filename}</DialogTitle>
        </DialogHeader>
        <img
          src={src}
          alt={filename}
          className="mx-auto block max-h-[70vh] max-w-full rounded-sm"
        />
      </DialogContent>
    </Dialog>
  )
}
