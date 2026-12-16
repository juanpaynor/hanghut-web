'use client'

import { useState, useEffect, useRef, useCallback } from 'react'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Button } from '@/components/ui/button'
import { Loader2, MapPin } from 'lucide-react'

interface PlaceResult {
    address: string
    city: string
    latitude: number
    longitude: number
    venue_name?: string
}

interface GooglePlacesAutocompleteProps {
    onPlaceSelected: (place: PlaceResult) => void
    /** Fires on every keystroke. Lets the parent know the organizer has typed an
     *  address that is NOT yet located, so it can say "pick a suggestion or pin
     *  it" instead of the old "Address is required" while text is visibly there. */
    onManualInput?: (text: string) => void
    /** Pre-fills the box when editing, so the saved address is what they see. */
    initialQuery?: string
    /** Saved coordinates, so the map opens on the existing pin when editing. */
    initialLocation?: { lat: number; lng: number } | null
    error?: string
}

// A prediction as we render it. Built from the NEW Places API
// (google.maps.places.AutocompleteSuggestion) — the classic AutocompleteService
// + PlacesService are deprecated and unavailable to new Google customers.
type Suggestion = {
    placeId: string
    mainText: string
    secondaryText: string
    prediction: google.maps.places.PlacePrediction
}

// The Philippines, as a PREFERENCE not a fence. This used to be
// includedRegionCodes: ['ph'], which is a hard filter: an organizer running a
// show in Taiwan could type the full address and get zero suggestions, could
// never set coordinates, and was told "Address is required". locationBias
// ranks PH results first while still returning the rest of the world.
const PH_BOUNDS: google.maps.LatLngBoundsLiteral = { south: 4.5, west: 116.9, north: 21.2, east: 126.7 }
const PH_CENTER = { lat: 12.8797, lng: 121.774 }

/** City from Places address components. Countries name their "city" level
 *  differently (Taoyuan City is a locality, London is a postal_town, Singapore
 *  has neither), so walk down the levels instead of assuming the PH shape. */
function cityFrom(components: google.maps.places.AddressComponent[] | undefined | null): string {
    if (!components) return ''
    for (const type of ['locality', 'postal_town', 'administrative_area_level_2', 'administrative_area_level_1', 'country']) {
        const c = components.find((x) => x.types.includes(type))
        if (c?.longText) return c.longText
    }
    return ''
}

/** location may be a LatLng (methods) or a LatLngLiteral (plain numbers). */
function toLatLng(loc: google.maps.LatLng | google.maps.LatLngLiteral | null | undefined) {
    if (!loc) return null
    const lat = typeof loc.lat === 'function' ? loc.lat() : loc.lat
    const lng = typeof loc.lng === 'function' ? loc.lng() : loc.lng
    return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null
}

export function GooglePlacesAutocomplete({
    onPlaceSelected, onManualInput, initialQuery, initialLocation, error,
}: GooglePlacesAutocompleteProps) {
    const [query, setQuery] = useState(initialQuery ?? '')
    const [predictions, setPredictions] = useState<Suggestion[]>([])
    const [isLoading, setIsLoading] = useState(false)
    const [showPredictions, setShowPredictions] = useState(false)
    const [searched, setSearched] = useState(false)
    const [apiReady, setApiReady] = useState(false)
    const ready = useRef(false)
    // A session token groups the keystrokes of one search + the details fetch into
    // a single billable session (Google best practice); refreshed after each pick.
    const sessionToken = useRef<google.maps.places.AutocompleteSessionToken | null>(null)
    const debounceTimer = useRef<NodeJS.Timeout | null>(null)

    // ── Manual pin fallback ─────────────────────────────────────────────────
    // For venues Google does not know (a pub on a 5th floor, a new studio):
    // the organizer keeps their typed address and drops the pin themselves.
    // The coordinates are REAL ones they chose — never a dummy — so the
    // events_location_required_unless_online constraint stays meaningful.
    const [pinOpen, setPinOpen] = useState(false)
    const [pin, setPin] = useState<{ lat: number; lng: number } | null>(null)
    const [pinCity, setPinCity] = useState('')
    const [pinStatus, setPinStatus] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle')
    const mapDiv = useRef<HTMLDivElement | null>(null)
    const mapRef = useRef<google.maps.Map | null>(null)
    const markerRef = useRef<google.maps.Marker | null>(null)

    // Load the Maps JS API + the Places library once, then mark ready.
    useEffect(() => {
        let isMounted = true

        const initService = async () => {
            try {
                await google.maps.importLibrary('places')
                if (isMounted) {
                    ready.current = true
                    setApiReady(true)
                    sessionToken.current = new google.maps.places.AutocompleteSessionToken()
                }
            } catch (err) {
                console.error('Google Maps Places library init error:', err)
            }
        }

        const scriptId = 'google-maps-script'
        const callbackName = 'initGoogleMaps'
        ;(window as unknown as Record<string, () => void>)[callbackName] = () => { void initService() }

        if (document.getElementById(scriptId)) {
            // Script already present (e.g. remounted) — init directly once loaded.
            if (window.google?.maps) void initService()
        } else {
            const script = document.createElement('script')
            script.id = scriptId
            script.src = `https://maps.googleapis.com/maps/api/js?key=${process.env.NEXT_PUBLIC_GOOGLE_PLACES_API_KEY}&libraries=places&v=weekly&loading=async&callback=${callbackName}`
            script.async = true
            script.defer = true
            document.head.appendChild(script)
        }

        return () => { isMounted = false }
    }, [])

    // Debounced autocomplete via the new AutocompleteSuggestion API.
    const searchPlaces = useCallback(async (searchQuery: string) => {
        if (!searchQuery.trim() || !ready.current) {
            setPredictions([])
            setSearched(false)
            return
        }
        setIsLoading(true)
        try {
            const { suggestions } = await google.maps.places.AutocompleteSuggestion.fetchAutocompleteSuggestions({
                input: searchQuery,
                // Worldwide, Philippines first. `region` also formats PH
                // addresses the local way; it never excludes other countries.
                region: 'ph',
                locationBias: PH_BOUNDS,
                sessionToken: sessionToken.current ?? undefined,
            })
            const mapped: Suggestion[] = suggestions
                .map((s) => s.placePrediction)
                .filter((p): p is google.maps.places.PlacePrediction => p != null)
                .map((p) => ({
                    placeId: p.placeId,
                    mainText: p.mainText?.text ?? p.text.text,
                    secondaryText: p.secondaryText?.text ?? '',
                    prediction: p,
                }))
            setPredictions(mapped)
            setShowPredictions(mapped.length > 0)
        } catch (err) {
            console.error('Autocomplete error:', err)
            setPredictions([])
        } finally {
            setSearched(true)
            setIsLoading(false)
        }
    }, [])

    // Handle input change with a 400ms debounce.
    const handleInputChange = (value: string) => {
        setQuery(value)
        setSearched(false)
        onManualInput?.(value)
        if (debounceTimer.current) clearTimeout(debounceTimer.current)
        debounceTimer.current = setTimeout(() => { void searchPlaces(value) }, 400)
    }

    const handlePlaceSelect = async (suggestion: Suggestion) => {
        setQuery(suggestion.mainText)
        setShowPredictions(false)
        setPinOpen(false)
        setIsLoading(true)
        try {
            const place = suggestion.prediction.toPlace()
            await place.fetchFields({
                fields: ['displayName', 'formattedAddress', 'location', 'addressComponents'],
            })

            const loc = toLatLng(place.location)
            if (!loc) throw new Error('Place has no location')

            const address = place.formattedAddress || suggestion.mainText
            // Show what will actually be saved, not just the short name.
            setQuery(address)
            onPlaceSelected({
                address,
                // No more silent 'Manila' default: a Taiwan venue saved with
                // city = Manila is wrong on every listing that shows the city.
                city: cityFrom(place.addressComponents),
                latitude: loc.lat,
                longitude: loc.lng,
                venue_name: place.displayName ?? undefined,
            })
        } catch (err) {
            console.error('Place details error:', err)
        } finally {
            setIsLoading(false)
            // Fresh token starts a new billable session for the next search.
            sessionToken.current = new google.maps.places.AutocompleteSessionToken()
        }
    }

    // Build the map when the pin panel opens. Centre: the pin they already
    // have, else Google's best text match for what they typed, else the PH.
    useEffect(() => {
        if (!pinOpen || !apiReady) return
        let cancelled = false
        setPinStatus('loading')

        const build = async () => {
            try {
                const { Map } = await google.maps.importLibrary('maps') as google.maps.MapsLibrary
                const { Marker } = await google.maps.importLibrary('marker') as google.maps.MarkerLibrary

                let center = pin ?? initialLocation ?? null
                let zoom = center ? 17 : 5
                if (!center && query.trim()) {
                    try {
                        const { places } = await google.maps.places.Place.searchByText({
                            textQuery: query.trim(),
                            fields: ['location', 'addressComponents'],
                            maxResultCount: 1,
                        })
                        const hit = toLatLng(places?.[0]?.location)
                        if (hit) {
                            center = hit
                            zoom = 16
                            if (!cancelled) setPinCity(cityFrom(places[0].addressComponents))
                        }
                    } catch {
                        // Not found is fine: they place the pin by hand.
                    }
                }
                if (cancelled || !mapDiv.current) return

                const map = new Map(mapDiv.current, {
                    center: center ?? PH_CENTER,
                    zoom,
                    streetViewControl: false,
                    mapTypeControl: false,
                    fullscreenControl: false,
                    clickableIcons: false,
                })
                mapRef.current = map

                const marker = new Marker({ map, draggable: true })
                markerRef.current = marker
                const placeAt = (lat: number, lng: number) => {
                    marker.setPosition({ lat, lng })
                    setPin({ lat, lng })
                }
                // Only pre-drop the pin where we're confident: their saved pin.
                // A text-search guess is a starting view, they confirm by tapping.
                if (pin ?? initialLocation) {
                    const p = (pin ?? initialLocation)!
                    placeAt(p.lat, p.lng)
                }
                map.addListener('click', (e: google.maps.MapMouseEvent) => {
                    if (e.latLng) placeAt(e.latLng.lat(), e.latLng.lng())
                })
                marker.addListener('dragend', () => {
                    const p = marker.getPosition()
                    if (p) setPin({ lat: p.lat(), lng: p.lng() })
                })
                setPinStatus('ready')
            } catch (err) {
                console.error('Map init error:', err)
                if (!cancelled) setPinStatus('failed')
            }
        }
        void build()
        return () => {
            cancelled = true
            markerRef.current?.setMap(null)
            markerRef.current = null
            mapRef.current = null
        }
        // Rebuild only when the panel opens; pin/query changes are handled
        // by the listeners above and must not reset the map under their finger.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [pinOpen, apiReady])

    const confirmPin = () => {
        if (!pin || !query.trim()) return
        onPlaceSelected({
            address: query.trim(),
            city: pinCity,
            latitude: pin.lat,
            longitude: pin.lng,
        })
        setPinOpen(false)
    }

    // Cleanup timer on unmount
    useEffect(() => {
        return () => {
            if (debounceTimer.current) clearTimeout(debounceTimer.current)
        }
    }, [])

    const noMatches = searched && !isLoading && predictions.length === 0 && query.trim().length >= 3

    return (
        <div className="relative">
            <Label htmlFor="address">Address *</Label>
            <div className="relative">
                <Input
                    id="address"
                    value={query}
                    onChange={(e) => handleInputChange(e.target.value)}
                    onFocus={() => predictions.length > 0 && setShowPredictions(true)}
                    placeholder="Search for a venue or address, anywhere in the world"
                    className={error ? 'border-red-500' : ''}
                    autoComplete="off"
                />
                {isLoading && (
                    <Loader2 className="absolute right-3 top-1/2 -translate-y-1/2 h-4 w-4 animate-spin text-muted-foreground" />
                )}
            </div>

            {/* Predictions Dropdown */}
            {showPredictions && predictions.length > 0 && (
                <div className="absolute z-50 w-full mt-1 bg-popover border border-border rounded-md shadow-lg max-h-60 overflow-auto">
                    {predictions.map((prediction) => (
                        <button
                            key={prediction.placeId}
                            type="button"
                            className="w-full px-4 py-3 text-left hover:bg-muted transition-colors flex items-start gap-3"
                            onClick={() => handlePlaceSelect(prediction)}
                        >
                            <MapPin className="h-5 w-5 text-muted-foreground mt-0.5 flex-shrink-0" />
                            <div className="flex-1 min-w-0">
                                <p className="font-medium text-sm truncate">
                                    {prediction.mainText}
                                </p>
                                <p className="text-xs text-muted-foreground truncate">
                                    {prediction.secondaryText}
                                </p>
                            </div>
                        </button>
                    ))}
                </div>
            )}

            {error && <p className="text-sm text-red-500 mt-1">{error}</p>}
            <p className="text-xs text-muted-foreground mt-1">
                {noMatches ? 'No matches for that address. ' : 'Start typing, then pick your venue from the list. '}
                {apiReady && !pinOpen && (
                    <button
                        type="button"
                        className="font-medium text-primary underline underline-offset-2"
                        onClick={() => setPinOpen(true)}
                    >
                        Can&apos;t find it? Pin it on the map
                    </button>
                )}
            </p>

            {pinOpen && (
                <div className="mt-3 rounded-lg border p-3 space-y-2">
                    <p className="text-sm">
                        {query.trim()
                            ? <>Tap the map where <strong>{query.trim()}</strong> is. Drag the pin to adjust.</>
                            : 'Type the venue address above first, then tap the map where it is.'}
                    </p>
                    <div ref={mapDiv} className="h-72 w-full rounded-md bg-muted" />
                    {pinStatus === 'loading' && (
                        <p className="text-xs text-muted-foreground">Loading map…</p>
                    )}
                    {pinStatus === 'failed' && (
                        <p className="text-xs text-red-500">The map could not load. Check your connection and try again.</p>
                    )}
                    <div className="flex items-center justify-between gap-2">
                        <p className="text-xs text-muted-foreground tabular-nums">
                            {pin ? `Pinned at ${pin.lat.toFixed(6)}, ${pin.lng.toFixed(6)}` : 'No pin yet'}
                        </p>
                        <div className="flex gap-2">
                            <Button type="button" variant="ghost" size="sm" onClick={() => setPinOpen(false)}>
                                Cancel
                            </Button>
                            <Button type="button" size="sm" disabled={!pin || !query.trim()} onClick={confirmPin}>
                                Use this pin
                            </Button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    )
}
