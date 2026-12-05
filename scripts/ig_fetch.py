"""Fetch one public Instagram profile's recent posts with instaloader. Prints JSON to stdout.
Called by server/sources/instagram.js.

Usage: python -I ig_fetch.py <target_username> [session_username] [session_file] [max_posts]
With no session it reads anonymously, as a logged-out visitor would: public accounts only, no account
at risk. Instagram rate-limits logged-out reads per IP, so the server fetches one profile at a time,
spaced out, and backs off on errors.
"""
import json
import sys
from itertools import islice

import instaloader


def media(post):
    if post.typename == "GraphSidecar":
        return [{"type": "video" if n.is_video else "image",
                 "url": n.video_url if n.is_video else n.display_url,
                 **({"preview": n.display_url} if n.is_video else {})}
                for n in post.get_sidecar_nodes()]
    if post.is_video:
        return [{"type": "video", "url": post.video_url, "preview": post.url,
                 "duration": post.video_duration}]
    return [{"type": "image", "url": post.url}]


def main():
    target = sys.argv[1]
    user = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] else None
    session_file = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else None
    max_posts = int(sys.argv[4]) if len(sys.argv) > 4 and sys.argv[4] else 12
    L = instaloader.Instaloader(quiet=True, download_pictures=False, download_videos=False,
                                save_metadata=False, max_connection_attempts=2)
    if user:
        L.load_session_from_file(user, session_file)
    profile = instaloader.Profile.from_username(L.context, target)
    out = {"profile": {"username": profile.username, "full_name": profile.full_name,
                       "avatar": profile.profile_pic_url, "followers": profile.followers,
                       "bio": profile.biography, "is_private": profile.is_private},
           "posts": []}
    if not profile.is_private or profile.followed_by_viewer:
        # Pinned posts come first, so read a few beyond the newest.
        for post in islice(profile.get_posts(), max_posts):
            out["posts"].append({
                "nativeId": post.shortcode,
                "url": f"https://www.instagram.com/p/{post.shortcode}/",
                "text": post.caption or "",
                "createdAt": int(post.date_utc.timestamp() * 1000),
                "media": media(post),
                "quote": None,
                "likes": post.likes, "replies": post.comments, "reposts": None,
                "views": post.video_view_count if post.is_video else None,
            })
    print(json.dumps(out))


if __name__ == "__main__":
    main()
