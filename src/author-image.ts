export function authorImageSources(avatar: string) {
  // The cdn-avatars URL is HF's cropped square rendition. Never rewrite it
  // to the cdn-uploads original: that is the full uncropped photo, which
  // renders as a shrunken snapshot instead of the profile picture.
  return { primary: avatar, fallback: avatar };
}
