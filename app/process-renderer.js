window.onload = async (e) => {
  window.stretchly.onPlaySound(async (file, volume) => {
    const customAudio = file === 'silence'
      ? null
      : await window.electronApi.resolveLocalAudio(`${file}.wav`)
    const source = customAudio || `audio/${file}.wav`
    __electronLog.info(`Stretchly: playing ${source} (volume: ${volume})`)
    const audio = new Audio(source)
    audio.volume = volume
    audio.play().catch(exception => __electronLog.error(exception))
  })

  window.stretchly.onShowNotification(async (text, silent) => {
    __electronLog.info(`Stretchly: showing notification "${text}" (silent: ${silent})`)
    const title = await window.utils.shouldShowNotificationTitle(
      await window.runtime.platform(),
      await window.runtime.getSystemVersion()
    )
      ? 'Stretchly'
      : ''
    const notification = new Notification(title, {
      body: text,
      requireInteraction: true,
      silent,
      icon: '../build/icon.ico'
    })
    setTimeout(() => notification.close(), 7000)
  })
}
