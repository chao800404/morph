# Astro preview layers

Astro renders HTML without the React component chain used by Start. Source
locations identify authored elements but a repeated location is not a DOM
identity. The current framework gate also hides navigation when it disables
structure mutations. Keep that write gate and the existing Hide controls.

Use the existing Astro compiler transform only in preview. Pair morph:c
comments for proven local imports using the runtime Fragment alias, call site
and source version. Leave s2 and external use markers independent. Skip
slot-sensitive and ambiguous calls. Unpaired comments contribute no names.
Walk rendered siblings within each boundary, treating islands as opaque.
Group identical source sites under the same parent and descend into the
selected copy or the first one. Keep the existing protocol size limits.

Report rows through the existing structure channel. Resolve a row back to
a live DOM element in the iframe and run ordinary selection and reveal.
Never send display ordinals as write locations. Highlight the active row,
reveal ancestors and preserve expansion across refreshes. Test malformed
markers, repeated calls, navigation, selection, compiler semantics and the
unchanged Start path. Production builds do not load this transform.
