import type { AppRoute, ParsedLocation, ReferenceQuery } from './routes.ts'
import { createSignal, onSettled } from 'solid-js'
import { buildLocationHref, parseLocation } from './routes.ts'

export interface NavigateOptions {
  replace?: boolean
  ref?: ReferenceQuery | null | 'preserve'
}

export function createAppRouter() {
  const initial = parseLocation(window.location.pathname, window.location.search, window.location.hash)
  const [locationState, setLocationState] = createSignal<ParsedLocation>(initial)

  onSettled(() => {
    if (initial.needsCanonicalReplace) {
      const canonical = buildLocationHref(initial.route, initial.ref)
      window.history.replaceState(null, '', canonical)
    }

    const onPopState = () => {
      const parsed = parseLocation(window.location.pathname, window.location.search, window.location.hash)
      if (parsed.needsCanonicalReplace) {
        const canonical = buildLocationHref(parsed.route, parsed.ref)
        window.history.replaceState(null, '', canonical)
        setLocationState({ ...parsed, needsCanonicalReplace: false })
        return
      }
      setLocationState(parsed)
    }

    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  })

  function navigate(nextRoute: AppRoute, options: NavigateOptions = {}) {
    const current = locationState()
    const nextRef = options.ref === 'preserve' ? current.ref : (options.ref ?? null)
    const targetHref = buildLocationHref(nextRoute, nextRef)
    const currentHref = `${window.location.pathname}${window.location.search}${window.location.hash}`

    if (targetHref === currentHref) {
      return
    }

    if (options.replace === true) {
      window.history.replaceState(null, '', targetHref)
    } else {
      window.history.pushState(null, '', targetHref)
    }

    setLocationState({
      route: nextRoute,
      ref: nextRoute.kind === 'home' ? null : nextRef,
      needsCanonicalReplace: false,
    })
  }

  function setReference(nextRef: ReferenceQuery | null, options: { replace?: boolean } = {}) {
    const current = locationState()
    if (current.route.kind !== 'course') {
      return
    }
    navigate(current.route, {
      replace: options.replace ?? false,
      ref: nextRef,
    })
  }

  return {
    locationState,
    route: () => locationState().route,
    reference: () => locationState().ref,
    navigate,
    setReference,
  }
}
