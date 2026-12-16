'use client'

import { BellRing } from 'lucide-react'
import { useRouter } from 'next/navigation'
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { useCheckStream } from './check-stream.tsx'
import { repositoryHref } from './repository-href.ts'

// Whether this browser can show Notifications.
function supported (): boolean {
  return typeof window !== 'undefined' && 'Notification' in window
}

// Refreshes the page after every check and shows the check's Notifications.
// Asks for permission to show them on load, and offers a button to ask again
// while permission is neither granted nor denied.
export function LiveUpdates () {
  const router = useRouter()
  const [permission, setPermission] = useState<NotificationPermission>()

  function ask () {
    Notification.requestPermission().then(setPermission)
  }

  useEffect(() => {
    if (!supported()) return
    setPermission(Notification.permission)
    if (Notification.permission === 'default') ask()
  }, [])

  useCheckStream(({ sentAt, notifications }) => {
    router.refresh()
    if (!supported() || Notification.permission !== 'granted') return
    for (const { id, kind, repository, title, body } of notifications) {
      // Every open tab shows the same Notifications; one tag per check and
      // Review request or review shows each once. A Review request announced
      // again, as when its PR was a draft for a while, gets a new tag: the
      // browser would replace its earlier Notification without alerting.
      const shown = new Notification(title, { body, tag: `${sentAt} ${id}` })
      shown.onclick = () => {
        window.focus()
        router.push(repositoryHref(repository, kind === 'review request' ? 'review-inbox' : 'authored-prs'))
      }
    }
  })

  if (permission !== 'default') return null
  return (
    <Button
      variant='ghost'
      size='icon'
      aria-label='Turn on Notifications'
      title='Turn on Notifications'
      onClick={ask}
    >
      <BellRing />
    </Button>
  )
}
