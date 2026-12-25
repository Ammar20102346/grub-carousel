/*
 * carousel.c - Phase 0 GRUB UEFI carousel prototype module
 *
 * Proves the complete display/input/exit lifecycle for the graphical
 * boot card launcher described in the project blueprint:
 *   - display profile selection through GRUB/UEFI GOP
 *   - pre-rendered PNG card display via GRUB's video/bitmap stack
 *   - circular left/right navigation with on-demand image loading
 *   - Enter / Esc / q / Q handling and optional timeout
 *   - execution of existing GRUB menu entries by stable id
 *   - UEFI firmware setup and machine shutdown actions
 *   - non-recursive fallback to the original text menu
 *
 * This is a spike-quality implementation, not the final runtime.
 */

#include <grub/types.h>
#include <grub/dl.h>
#include <grub/misc.h>
#include <grub/mm.h>
#include <grub/err.h>
#include <grub/env.h>
#include <grub/file.h>
#include <grub/command.h>
#include <grub/term.h>
#include <grub/video.h>
#include <grub/bitmap.h>
#include <grub/menu.h>
#include <grub/loader.h>
#include <grub/script_sh.h>
#include <grub/normal.h>
#include <grub/auth.h>
#include <grub/time.h>
#include <grub/i18n.h>

#include <stdarg.h>

GRUB_MOD_LICENSE ("GPLv3+");

#define CAROUSEL_MANIFEST_VERSION	1
#define CAROUSEL_MAX_CARDS		64
#define CAROUSEL_MAX_MODES		16
#define CAROUSEL_MAX_ID_LEN		63
#define CAROUSEL_MAX_PATH_LEN		255
#define CAROUSEL_MAX_LINE_LEN		511
#define CAROUSEL_MAX_TIMEOUT_SECONDS	86400U
#define CAROUSEL_MAX_DIMENSION		8192U
#define CAROUSEL_MAX_PIXELS		33554432ULL

enum carousel_action_type
{
  CAROUSEL_ACTION_ENTRY = 0,
  CAROUSEL_ACTION_FWSETUP,
  CAROUSEL_ACTION_SHUTDOWN
};

struct carousel_action
{
  enum carousel_action_type type;
  char target[CAROUSEL_MAX_ID_LEN + 1];
};

struct carousel_card
{
  char id[CAROUSEL_MAX_ID_LEN + 1];
  char image[CAROUSEL_MAX_PATH_LEN + 1];
  struct carousel_action action;
};

struct carousel_manifest
{
  unsigned width;
  unsigned height;
  char default_id[CAROUSEL_MAX_ID_LEN + 1];
  unsigned default_index;
  unsigned timeout_seconds;
  unsigned card_count;
  struct carousel_card cards[CAROUSEL_MAX_CARDS];
};

struct carousel_mode
{
  unsigned width;
  unsigned height;
};

struct carousel_modes
{
  struct carousel_mode items[CAROUSEL_MAX_MODES];
  unsigned count;
};

struct carousel_run
{
  struct carousel_manifest *manifest;
  struct grub_video_bitmap *bitmap;
  int video_active;
  int verbose;
};

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

static void
carousel_log (int verbose, const char *fmt, ...)
{
  va_list ap;

  if (!verbose)
    return;

  va_start (ap, fmt);
  grub_vprintf (fmt, ap);
  va_end (ap);
}

static grub_err_t
manifest_error (unsigned line, const char *fmt, ...)
{
  char msg[160];
  va_list ap;

  va_start (ap, fmt);
  grub_vsnprintf (msg, sizeof (msg), fmt, ap);
  va_end (ap);

  return grub_error (GRUB_ERR_BAD_FILE_TYPE, N_("manifest line %u: %s"),
                     line, msg);
}

static int
parse_uint_token (const char *s, unsigned *out)
{
  unsigned long long v = 0;
  const char *p = s;

  if (!s || !*s)
    return 0;

  for (; *p; p++)
    {
      unsigned d;

      if (*p < '0' || *p > '9')
        return 0;
      d = (unsigned) (*p - '0');
      if (v > (0xffffffffULL - d) / 10ULL)
        return 0;
      v = v * 10ULL + d;
    }

  *out = (unsigned) v;
  return 1;
}

static int
is_valid_id_char (char c)
{
  return (c >= 'a' && c <= 'z')
         || (c >= 'A' && c <= 'Z')
         || (c >= '0' && c <= '9')
         || c == '_' || c == '-' || c == '.';
}

static int
is_valid_id (const char *s)
{
  grub_size_t len, i;

  if (!s)
    return 0;

  len = grub_strlen (s);
  if (len == 0 || len > CAROUSEL_MAX_ID_LEN)
    return 0;

  for (i = 0; i < len; i++)
    if (!is_valid_id_char (s[i]))
      return 0;

  return 1;
}

static int
is_printable_token (const char *s)
{
  const unsigned char *p = (const unsigned char *) s;

  if (!s || !*s)
    return 0;

  for (; *p; p++)
    if (*p < 0x21 || *p > 0x7e)
      return 0;

  return 1;
}

static int
has_png_suffix (const char *s)
{
  grub_size_t len = grub_strlen (s);

  return len >= 4 && grub_strcasecmp (s + len - 4, ".png") == 0;
}

static int
is_valid_image_path (const char *s)
{
  grub_size_t len;

  if (!is_printable_token (s))
    return 0;

  len = grub_strlen (s);
  if (len > CAROUSEL_MAX_PATH_LEN)
    return 0;

  if (s[0] != '/' && s[0] != '(')
    return 0;

  return has_png_suffix (s);
}

static int
have_active_input (void)
{
  struct grub_term_input *term;

  FOR_ACTIVE_TERM_INPUTS (term)
    return 1;

  return 0;
}

/* Strip grub_error()'s "file:function:line:" prefix to keep a nested cause
   short enough to fit into grub_errmsg (GRUB_MAX_ERRMSG bytes). */
static const char *
errmsg_body (const char *msg)
{
  const char *p = msg;
  unsigned i;

  for (i = 0; i < 3; i++)
    {
      p = grub_strchr (p, ':');
      if (!p)
        return msg;
      p++;
    }

  return p;
}

/* ------------------------------------------------------------------ */
/* Manifest parsing                                                    */
/* ------------------------------------------------------------------ */

/*
 * Read one CRLF/LF-terminated line from FILE into BUF.
 * Returns 1 for a line, 0 for EOF, -1 if the line is too long,
 * and -2 on a read error (with grub_errno set).
 */
static int
read_manifest_line (grub_file_t file, char *buf, grub_size_t cap)
{
  grub_size_t len = 0;
  int any = 0;
  char c;

  for (;;)
    {
      grub_ssize_t n = grub_file_read (file, &c, 1);

      if (n < 0)
        return -2;
      if (n == 0)
        break;

      any = 1;

      if (c == '\r')
        continue;

      if (c == '\n')
        {
          buf[len] = '\0';
          return 1;
        }

      if (len + 1 >= cap)
        return -1;

      buf[len++] = c;
    }

  if (!any)
    return 0;

  buf[len] = '\0';
  return 1;
}

static void
trim_whitespace (char *s)
{
  char *start = s;
  grub_size_t len;

  while (*start == ' ' || *start == '\t')
    start++;

  if (start != s)
    grub_memmove (s, start, grub_strlen (start) + 1);

  len = grub_strlen (s);
  while (len > 0 && (s[len - 1] == ' ' || s[len - 1] == '\t'))
    s[--len] = '\0';
}

static int
split_tokens (char *line, char **tokens, int max_tokens)
{
  char *p = line;
  int count = 0;

  for (;;)
    {
      while (*p == ' ' || *p == '\t')
        p++;

      if (!*p)
        break;

      if (count >= max_tokens)
        return -1;

      tokens[count++] = p;

      while (*p && *p != ' ' && *p != '\t')
        p++;

      if (*p)
        *p++ = '\0';
    }

  return count;
}

static grub_err_t
parse_action (const char *token, struct carousel_action *action)
{
  if (grub_strcmp (token, "fwsetup") == 0)
    {
      action->type = CAROUSEL_ACTION_FWSETUP;
      action->target[0] = '\0';
      return GRUB_ERR_NONE;
    }

  if (grub_strcmp (token, "shutdown") == 0)
    {
      action->type = CAROUSEL_ACTION_SHUTDOWN;
      action->target[0] = '\0';
      return GRUB_ERR_NONE;
    }

  if (grub_strncmp (token, "entry:", 6) == 0)
    {
      const char *id = token + 6;

      if (!is_valid_id (id))
        return grub_error (GRUB_ERR_BAD_FILE_TYPE,
                           N_("invalid menu entry id in action `%s'"), token);

      action->type = CAROUSEL_ACTION_ENTRY;
      grub_memcpy (action->target, id, grub_strlen (id) + 1);
      return GRUB_ERR_NONE;
    }

  return grub_error (GRUB_ERR_BAD_FILE_TYPE,
                     N_("unknown action identifier `%s'"), token);
}

static int
manifest_card_id_exists (const struct carousel_manifest *m, const char *id,
                         unsigned count)
{
  unsigned i;

  for (i = 0; i < count; i++)
    if (grub_strcmp (m->cards[i].id, id) == 0)
      return 1;

  return 0;
}

static grub_err_t
manifest_parse (struct carousel_manifest *m, const char *path)
{
  enum
    {
      SEEN_VERSION = 1 << 0,
      SEEN_PROFILE = 1 << 1,
      SEEN_DEFAULT = 1 << 2,
      SEEN_TIMEOUT = 1 << 3,
      SEEN_CARDS = 1 << 4
    };

  grub_file_t file;
  char line[CAROUSEL_MAX_LINE_LEN + 1];
  unsigned seen = 0;
  unsigned lineno = 0;
  unsigned declared_cards = 0;
  grub_err_t err = GRUB_ERR_NONE;
  int status;

  grub_memset (m, 0, sizeof (*m));

  file = grub_file_open (path, GRUB_FILE_TYPE_CONFIG);
  if (!file)
    return grub_errno != GRUB_ERR_NONE
           ? grub_errno
           : grub_error (GRUB_ERR_FILE_NOT_FOUND,
                         N_("cannot open manifest `%s'"), path);

  for (;;)
    {
      char *tokens[6];
      int ntokens;

      status = read_manifest_line (file, line, sizeof (line));
      if (status == 0)
        break;
      if (status == -1)
        {
          err = manifest_error (lineno + 1, N_("line too long"));
          goto out;
        }
      if (status == -2)
        {
          err = grub_errno != GRUB_ERR_NONE
                ? grub_errno
                : grub_error (GRUB_ERR_FILE_READ_ERROR,
                              N_("cannot read manifest `%s'"), path);
          goto out;
        }

      lineno++;
      trim_whitespace (line);

      if (line[0] == '\0' || line[0] == '#')
        continue;

      ntokens = split_tokens (line, tokens, 6);
      if (ntokens < 0)
        {
          err = manifest_error (lineno, N_("too many fields"));
          goto out;
        }
      if (ntokens == 0)
        continue;

      if (grub_strcmp (tokens[0], "version") == 0)
        {
          unsigned v;

          if (seen & SEEN_VERSION)
            {
              err = manifest_error (lineno, N_("duplicate `version'"));
              goto out;
            }
          if (ntokens != 2 || !parse_uint_token (tokens[1], &v))
            {
              err = manifest_error (lineno, N_("invalid `version'"));
              goto out;
            }
          if (v != CAROUSEL_MANIFEST_VERSION)
            {
              err = manifest_error (lineno,
                                    N_("unsupported version %u"), v);
              goto out;
            }
          seen |= SEEN_VERSION;
        }
      else if (grub_strcmp (tokens[0], "profile") == 0)
        {
          unsigned w, h;

          if (seen & SEEN_PROFILE)
            {
              err = manifest_error (lineno, N_("duplicate `profile'"));
              goto out;
            }
          if (ntokens != 3
              || !parse_uint_token (tokens[1], &w)
              || !parse_uint_token (tokens[2], &h)
              || w == 0 || h == 0
              || w > CAROUSEL_MAX_DIMENSION
              || h > CAROUSEL_MAX_DIMENSION
              || (grub_uint64_t) w * h > CAROUSEL_MAX_PIXELS)
            {
              err = manifest_error (lineno, N_("invalid `profile'"));
              goto out;
            }
          m->width = w;
          m->height = h;
          seen |= SEEN_PROFILE;
        }
      else if (grub_strcmp (tokens[0], "default") == 0)
        {
          if (seen & SEEN_DEFAULT)
            {
              err = manifest_error (lineno, N_("duplicate `default'"));
              goto out;
            }
          if (ntokens != 2 || !is_valid_id (tokens[1]))
            {
              err = manifest_error (lineno, N_("invalid `default' card id"));
              goto out;
            }
          grub_memcpy (m->default_id, tokens[1],
                       grub_strlen (tokens[1]) + 1);
          seen |= SEEN_DEFAULT;
        }
      else if (grub_strcmp (tokens[0], "timeout") == 0)
        {
          unsigned t;

          if (seen & SEEN_TIMEOUT)
            {
              err = manifest_error (lineno, N_("duplicate `timeout'"));
              goto out;
            }
          if (ntokens != 2 || !parse_uint_token (tokens[1], &t)
              || t > CAROUSEL_MAX_TIMEOUT_SECONDS)
            {
              err = manifest_error (lineno, N_("invalid `timeout'"));
              goto out;
            }
          m->timeout_seconds = t;
          seen |= SEEN_TIMEOUT;
        }
      else if (grub_strcmp (tokens[0], "cards") == 0)
        {
          if (seen & SEEN_CARDS)
            {
              err = manifest_error (lineno, N_("duplicate `cards'"));
              goto out;
            }
          if (ntokens != 2
              || !parse_uint_token (tokens[1], &declared_cards)
              || declared_cards == 0
              || declared_cards > CAROUSEL_MAX_CARDS)
            {
              err = manifest_error (lineno, N_("invalid `cards' count"));
              goto out;
            }
          seen |= SEEN_CARDS;
        }
      else if (grub_strcmp (tokens[0], "card") == 0)
        {
          unsigned idx;
          struct carousel_card *card;
          grub_err_t aerr;

          if (ntokens != 5 || !parse_uint_token (tokens[1], &idx))
            {
              err = manifest_error (lineno, N_("invalid `card' record"));
              goto out;
            }
          if (idx >= CAROUSEL_MAX_CARDS || idx != m->card_count)
            {
              err = manifest_error (lineno,
                                    N_("card index %u out of order"), idx);
              goto out;
            }
          if (idx >= declared_cards && (seen & SEEN_CARDS))
            {
              err = manifest_error (lineno, N_("too many card records"));
              goto out;
            }
          if (!is_valid_id (tokens[2]))
            {
              err = manifest_error (lineno, N_("invalid card id `%s'"),
                                    tokens[2]);
              goto out;
            }
          if (manifest_card_id_exists (m, tokens[2], m->card_count))
            {
              err = manifest_error (lineno, N_("duplicate card id `%s'"),
                                    tokens[2]);
              goto out;
            }
          if (!is_valid_image_path (tokens[3]))
            {
              err = manifest_error (lineno,
                                    N_("invalid image path `%s'"), tokens[3]);
              goto out;
            }

          card = &m->cards[m->card_count];
          grub_memcpy (card->id, tokens[2], grub_strlen (tokens[2]) + 1);
          grub_memcpy (card->image, tokens[3], grub_strlen (tokens[3]) + 1);
          aerr = parse_action (tokens[4], &card->action);
          if (aerr != GRUB_ERR_NONE)
            {
              err = aerr;
              goto out;
            }
          m->card_count++;
        }
      else
        {
          err = manifest_error (lineno, N_("unknown field `%s'"), tokens[0]);
          goto out;
        }
    }

  if ((seen & (SEEN_VERSION | SEEN_PROFILE | SEEN_DEFAULT
               | SEEN_TIMEOUT | SEEN_CARDS))
      != (SEEN_VERSION | SEEN_PROFILE | SEEN_DEFAULT
          | SEEN_TIMEOUT | SEEN_CARDS))
    {
      err = grub_error (GRUB_ERR_BAD_FILE_TYPE,
                        N_("manifest `%s' is incomplete"), path);
      goto out;
    }

  if (m->card_count != declared_cards)
    {
      err = grub_error (GRUB_ERR_BAD_FILE_TYPE,
                        N_("manifest `%s' declares %u cards but lists %u"),
                        path, declared_cards, m->card_count);
      goto out;
    }

  {
    grub_size_t i;
    int found = -1;

    for (i = 0; i < m->card_count; i++)
      if (grub_strcmp (m->cards[i].id, m->default_id) == 0)
        {
          found = (int) i;
          break;
        }

    if (found < 0)
      {
        err = grub_error (GRUB_ERR_BAD_FILE_TYPE,
                          N_("manifest `%s': default card `%s' is not listed"),
                          path, m->default_id);
        goto out;
      }

    m->default_index = (unsigned) found;
  }

out:
  grub_file_close (file);
  return err;
}

/* ------------------------------------------------------------------ */
/* Mode list parsing                                                   */
/* ------------------------------------------------------------------ */

static grub_err_t
parse_modes (const char *spec, struct carousel_modes *modes)
{
  char buf[256];
  char *p;
  grub_size_t len;

  grub_memset (modes, 0, sizeof (*modes));

  if (!spec)
    return grub_error (GRUB_ERR_BAD_ARGUMENT, N_("missing mode list"));

  len = grub_strlen (spec);
  if (len == 0 || len >= sizeof (buf))
    return grub_error (GRUB_ERR_BAD_ARGUMENT, N_("invalid mode list length"));

  grub_memcpy (buf, spec, len + 1);
  p = buf;

  while (*p)
    {
      char tok[64];
      char *x;
      grub_size_t n = 0;
      unsigned w, h;

      while (*p == ' ' || *p == '\t' || *p == ',' || *p == ';')
        p++;

      if (!*p)
        break;

      while (*p && *p != ',' && *p != ';')
        {
          if (n + 1 >= sizeof (tok))
            return grub_error (GRUB_ERR_BAD_ARGUMENT,
                               N_("display profile token is too long"));
          tok[n++] = *p++;
        }
      tok[n] = '\0';

      {
        char *start = tok;
        char *end;

        while (*start == ' ' || *start == '\t')
          start++;
        end = start + grub_strlen (start);
        while (end > start && (end[-1] == ' ' || end[-1] == '\t'))
          *--end = '\0';
        if (!*start)
          continue;

        x = grub_strchr (start, 'x');
        if (!x)
          x = grub_strchr (start, 'X');
        if (!x)
          return grub_error (GRUB_ERR_BAD_ARGUMENT,
                             N_("invalid display profile `%s' (expected WxH)"),
                             start);

        *x = '\0';
        if (!parse_uint_token (start, &w)
            || !parse_uint_token (x + 1, &h)
            || w == 0 || h == 0
            || w > CAROUSEL_MAX_DIMENSION
            || h > CAROUSEL_MAX_DIMENSION
            || (grub_uint64_t) w * h > CAROUSEL_MAX_PIXELS)
          return grub_error (GRUB_ERR_BAD_ARGUMENT,
                             N_("invalid display profile `%s'"), start);
      }

      if (modes->count >= CAROUSEL_MAX_MODES)
        return grub_error (GRUB_ERR_BAD_ARGUMENT,
                           N_("too many display profiles (max %u)"),
                           (unsigned) CAROUSEL_MAX_MODES);

      modes->items[modes->count].width = w;
      modes->items[modes->count].height = h;
      modes->count++;
    }

  if (modes->count == 0)
    return grub_error (GRUB_ERR_BAD_ARGUMENT, N_("empty mode list"));

  return GRUB_ERR_NONE;
}

/* ------------------------------------------------------------------ */
/* Video/bitmap handling                                               */
/* ------------------------------------------------------------------ */

static void
cleanup_run (struct carousel_run *run)
{
  if (run->bitmap)
    {
      grub_video_bitmap_destroy (run->bitmap);
      run->bitmap = NULL;
    }

  if (run->video_active)
    {
      grub_video_restore ();
      run->video_active = 0;
    }

  if (run->manifest)
    {
      grub_free (run->manifest);
      run->manifest = NULL;
    }
}

/* Draw one card image and present it to the active display.  direction is 0
   for an immediate first frame, +1 when navigating right/next, or -1 when
   navigating left/previous.  The direction is exported as an environment hint
   for firmware presentation paths that copy the shadow buffer to the display
   (the boot-entry efi_gop image reveals in that direction as a horizontal
   sweep, instead of a top-to-bottom refresh artifact). */
static grub_err_t
load_and_show_card (struct carousel_run *run, unsigned index, int direction)
{
  const struct carousel_card *card;
  struct grub_video_bitmap *bitmap = NULL;
  grub_err_t err;
  unsigned expected_w = run->manifest->width;
  unsigned expected_h = run->manifest->height;

  if (index >= run->manifest->card_count)
    return grub_error (GRUB_ERR_BUG, N_("card index out of range"));

  card = &run->manifest->cards[index];

  grub_errno = GRUB_ERR_NONE;
  err = grub_video_bitmap_load (&bitmap, card->image);
  if (err != GRUB_ERR_NONE || bitmap == NULL)
    {
      grub_err_t cause = grub_errno;

      if (cause != GRUB_ERR_NONE)
        {
          char cause_msg[GRUB_MAX_ERRMSG];

          grub_memcpy (cause_msg, grub_errmsg, sizeof (cause_msg));
          cause_msg[sizeof (cause_msg) - 1] = '\0';
          if (bitmap)
            grub_video_bitmap_destroy (bitmap);
          return grub_error (cause, N_("card image `%s': %s"),
                             card->image, errmsg_body (cause_msg));
        }

      if (bitmap)
        grub_video_bitmap_destroy (bitmap);
      return grub_error (GRUB_ERR_BAD_FILE_TYPE,
                         N_("failed to load card image `%s'"), card->image);
    }

  if (bitmap->mode_info.width != expected_w
      || bitmap->mode_info.height != expected_h)
    {
      unsigned got_w = bitmap->mode_info.width;
      unsigned got_h = bitmap->mode_info.height;

      grub_video_bitmap_destroy (bitmap);
      return grub_error (GRUB_ERR_BAD_FILE_TYPE,
                         N_("card image `%s' is %ux%u, expected %ux%u"),
                         card->image, got_w, got_h, expected_w, expected_h);
    }

  if (direction > 0)
    grub_env_set ("carousel_slide_dir", "right");
  else if (direction < 0)
    grub_env_set ("carousel_slide_dir", "left");
  else
    grub_env_unset ("carousel_slide_dir");

  err = grub_video_blit_bitmap (bitmap, GRUB_VIDEO_BLIT_REPLACE,
                                0, 0, 0, 0, expected_w, expected_h);
  if (err == GRUB_ERR_NONE)
    err = grub_video_swap_buffers ();
  grub_env_unset ("carousel_slide_dir");

  if (err != GRUB_ERR_NONE)
    {
      grub_video_bitmap_destroy (bitmap);
      if (grub_errno != GRUB_ERR_NONE)
        return grub_errno;
      return grub_error (GRUB_ERR_BAD_DEVICE,
                         N_("failed to display card image `%s'"),
                         card->image);
    }

  if (run->bitmap)
    grub_video_bitmap_destroy (run->bitmap);
  run->bitmap = bitmap;

  return GRUB_ERR_NONE;
}

static grub_err_t
select_profile (struct carousel_run *run, const char *bundle,
                const struct carousel_modes *modes)
{
  unsigned i;

  for (i = 0; i < modes->count; i++)
    {
      unsigned w = modes->items[i].width;
      unsigned h = modes->items[i].height;
      char *manifest_path;
      char *mode_spec;
      struct grub_video_mode_info info;
      grub_err_t err;

      manifest_path = grub_xasprintf ("%s/%ux%u/manifest.txt", bundle, w, h);
      if (!manifest_path)
        return grub_errno;

      grub_errno = GRUB_ERR_NONE;
      err = manifest_parse (run->manifest, manifest_path);
      grub_free (manifest_path);

      if (err == GRUB_ERR_FILE_NOT_FOUND)
        {
          carousel_log (run->verbose,
                        "carousel: profile %ux%u has no manifest, skipping\n",
                        w, h);
          grub_errno = GRUB_ERR_NONE;
          continue;
        }
      if (err != GRUB_ERR_NONE)
        return err;

      if (run->manifest->width != w || run->manifest->height != h)
        return grub_error (GRUB_ERR_BAD_FILE_TYPE,
                           N_("manifest profile %ux%u does not match directory %ux%u"),
                           run->manifest->width, run->manifest->height, w, h);

      mode_spec = grub_xasprintf ("%ux%u", w, h);
      if (!mode_spec)
        return grub_errno;

      grub_errno = GRUB_ERR_NONE;
      err = grub_video_set_mode (mode_spec, GRUB_VIDEO_MODE_TYPE_PURE_TEXT, 0);
      if (err != GRUB_ERR_NONE)
        {
          carousel_log (run->verbose,
                        "carousel: display mode %s unavailable (%s)\n",
                        mode_spec, grub_errmsg);
          grub_free (mode_spec);
          grub_errno = GRUB_ERR_NONE;
          continue;
        }
      grub_free (mode_spec);
      run->video_active = 1;

      grub_memset (&info, 0, sizeof (info));
      err = grub_video_get_info (&info);
      if (err != GRUB_ERR_NONE)
        return err;

      if (info.width != w || info.height != h
          || !(info.mode_type & GRUB_VIDEO_MODE_TYPE_RGB))
        {
          carousel_log (run->verbose,
                        "carousel: mode %ux%u resolved to unusable %ux%u (type %x), skipping\n",
                        w, h, info.width, info.height, info.mode_type);
          grub_video_restore ();
          run->video_active = 0;
          grub_errno = GRUB_ERR_NONE;
          continue;
        }

      carousel_log (run->verbose,
                    "carousel: selected profile %ux%u, mode %ux%u, %u bpp, pitch %u, %u cards, default `%s', timeout %u\n",
                    w, h, info.width, info.height, info.bpp, info.pitch,
                    run->manifest->card_count, run->manifest->default_id,
                    run->manifest->timeout_seconds);
      return GRUB_ERR_NONE;
    }

  return grub_error (GRUB_ERR_NOT_IMPLEMENTED_YET,
                     N_("no matching display profile with a generated bundle"));
}

/* ------------------------------------------------------------------ */
/* Action execution                                                    */
/* ------------------------------------------------------------------ */

static grub_err_t
execute_entry_by_id (const char *id)
{
  grub_menu_t menu;
  grub_menu_entry_t entry = NULL, it;
  unsigned matches = 0;
  int errs_before;
  grub_err_t ret, err;

  menu = grub_env_get_menu ();
  if (!menu)
    return grub_error (GRUB_ERR_MENU,
                       N_("no menu context loaded; cannot execute entry `%s'"),
                       id);

  for (it = menu->entry_list; it; it = it->next)
    if (it->id && grub_strcmp (it->id, id) == 0)
      {
        entry = it;
        matches++;
      }

  if (matches == 0)
    return grub_error (GRUB_ERR_BAD_ARGUMENT,
                       N_("menu entry `%s' not found"), id);
  if (matches > 1)
    return grub_error (GRUB_ERR_BAD_ARGUMENT,
                       N_("menu entry id `%s' is not unique"), id);
  if (entry->submenu)
    return grub_error (GRUB_ERR_BAD_ARGUMENT,
                       N_("menu entry `%s' is a submenu, not a boot action"),
                       id);
  if (entry->restricted)
    {
      err = grub_auth_check_authentication (entry->users);
      if (err != GRUB_ERR_NONE)
        return err;
    }
  if (!entry->sourcecode)
    return grub_error (GRUB_ERR_BAD_ARGUMENT,
                       N_("menu entry `%s' has no source"), id);

  errs_before = grub_err_printed_errors;
  grub_errno = GRUB_ERR_NONE;

  ret = grub_script_execute_new_scope (entry->sourcecode,
                                       entry->argc, entry->args);
  if (ret != GRUB_ERR_NONE || grub_errno != GRUB_ERR_NONE)
    {
      if (grub_errno != GRUB_ERR_NONE)
        return grub_errno;
      return grub_error (GRUB_ERR_BAD_ARGUMENT,
                         N_("menu entry `%s' failed to execute"), id);
    }

  if (errs_before != grub_err_printed_errors)
    return grub_error (GRUB_ERR_BAD_ARGUMENT,
                       N_("menu entry `%s' reported an error"), id);

  if (grub_loader_is_loaded ())
    {
      grub_errno = GRUB_ERR_NONE;
      err = grub_command_execute ("boot", 0, NULL);
      if (err != GRUB_ERR_NONE || grub_errno != GRUB_ERR_NONE)
        {
          if (grub_errno != GRUB_ERR_NONE)
            return grub_errno;
          return grub_error (GRUB_ERR_UNKNOWN_OS,
                             N_("booting menu entry `%s' failed"), id);
        }
      return grub_error (GRUB_ERR_UNKNOWN_OS,
                         N_("booting menu entry `%s' returned unexpectedly"),
                         id);
    }

  return grub_error (GRUB_ERR_UNKNOWN_OS,
                     N_("menu entry `%s' did not load a bootable image"), id);
}

static grub_err_t
execute_fwsetup (void)
{
  grub_command_t cmd;
  char supported[] = "--is-supported";
  char *argv[1];
  grub_err_t err;

  cmd = grub_command_find ("fwsetup");
  if (!cmd)
    return grub_error (GRUB_ERR_FILE_NOT_FOUND,
                       N_("fwsetup command is not available"));

  argv[0] = supported;
  grub_errno = GRUB_ERR_NONE;
  err = grub_command_execute ("fwsetup", 1, argv);
  if (err != GRUB_ERR_NONE || grub_errno != GRUB_ERR_NONE)
    {
      grub_errno = GRUB_ERR_NONE;
      return grub_error (GRUB_ERR_NOT_IMPLEMENTED_YET,
                         N_("UEFI firmware setup is not supported by this firmware"));
    }

  grub_errno = GRUB_ERR_NONE;
  err = grub_command_execute ("fwsetup", 0, NULL);
  if (err != GRUB_ERR_NONE || grub_errno != GRUB_ERR_NONE)
    {
      if (grub_errno != GRUB_ERR_NONE)
        return grub_errno;
      return grub_error (GRUB_ERR_UNKNOWN_OS,
                         N_("requesting UEFI firmware setup failed"));
    }

  return grub_error (GRUB_ERR_UNKNOWN_OS,
                     N_("UEFI firmware setup returned unexpectedly"));
}

static grub_err_t
execute_shutdown (void)
{
  if (!grub_command_find ("halt"))
    return grub_error (GRUB_ERR_FILE_NOT_FOUND,
                       N_("halt command is not available"));

  grub_errno = GRUB_ERR_NONE;
  (void) grub_command_execute ("halt", 0, NULL);

  return grub_error (GRUB_ERR_UNKNOWN_OS,
                     N_("system shutdown did not complete"));
}

static grub_err_t
execute_action (const struct carousel_action *action)
{
  switch (action->type)
    {
    case CAROUSEL_ACTION_ENTRY:
      return execute_entry_by_id (action->target);

    case CAROUSEL_ACTION_FWSETUP:
      return execute_fwsetup ();

    case CAROUSEL_ACTION_SHUTDOWN:
      return execute_shutdown ();

    default:
      return grub_error (GRUB_ERR_BUG, N_("unknown carousel action"));
    }
}

/* ------------------------------------------------------------------ */
/* Main carousel loop                                                  */
/* ------------------------------------------------------------------ */

static grub_err_t
carousel_main (int argc, char **args, struct carousel_run *run,
               struct carousel_action *action, int *have_action)
{
  const char *bundle = NULL;
  const char *modes_spec = NULL;
  struct carousel_modes modes;
  grub_uint64_t timeout_ms = 0;
  grub_uint64_t deadline = 0;
  unsigned current;
  unsigned card_count;
  grub_err_t err;
  int i;

  for (i = 0; i < argc; i++)
    {
      if (grub_strcmp (args[i], "--bundle") == 0)
        {
          if (++i >= argc)
            return grub_error (GRUB_ERR_BAD_ARGUMENT,
                               N_("option `--bundle' requires an argument"));
          bundle = args[i];
        }
      else if (grub_strcmp (args[i], "--modes") == 0)
        {
          if (++i >= argc)
            return grub_error (GRUB_ERR_BAD_ARGUMENT,
                               N_("option `--modes' requires an argument"));
          modes_spec = args[i];
        }
      else if (grub_strcmp (args[i], "--verbose") == 0)
        run->verbose = 1;
      else
        return grub_error (GRUB_ERR_BAD_ARGUMENT,
                           N_("unknown option `%s'"), args[i]);
    }

  if (!bundle || !*bundle)
    return grub_error (GRUB_ERR_BAD_ARGUMENT,
                       N_("usage: carousel --bundle DIR --modes LIST"));
  if (!modes_spec)
    return grub_error (GRUB_ERR_BAD_ARGUMENT,
                       N_("usage: carousel --bundle DIR --modes LIST"));
  if (grub_strlen (bundle) > CAROUSEL_MAX_PATH_LEN)
    return grub_error (GRUB_ERR_BAD_ARGUMENT, N_("bundle path is too long"));

  if (!have_active_input ())
    return grub_error (GRUB_ERR_BAD_DEVICE,
                       N_("no active keyboard input terminal"));

  err = parse_modes (modes_spec, &modes);
  if (err != GRUB_ERR_NONE)
    return err;

  run->manifest = grub_zalloc (sizeof (*run->manifest));
  if (!run->manifest)
    return grub_errno;

  err = select_profile (run, bundle, &modes);
  if (err != GRUB_ERR_NONE)
    return err;

  card_count = run->manifest->card_count;
  current = run->manifest->default_index;

  if (run->manifest->timeout_seconds > 0)
    {
      timeout_ms = (grub_uint64_t) run->manifest->timeout_seconds * 1000ULL;
      deadline = grub_get_time_ms () + timeout_ms;
    }

  carousel_log (run->verbose, "carousel: showing default card %u `%s'\n",
                current, run->manifest->cards[current].id);

  err = load_and_show_card (run, current, 0);
  if (err != GRUB_ERR_NONE)
    return err;

  for (;;)
    {
      int key = grub_getkey_noblock ();

      if (key == GRUB_TERM_NO_KEY)
        {
          if (run->manifest->timeout_seconds > 0
              && grub_get_time_ms () >= deadline)
            {
              carousel_log (run->verbose,
                            "carousel: timeout, executing card %u `%s'\n",
                            current, run->manifest->cards[current].id);
              *action = run->manifest->cards[current].action;
              *have_action = 1;
              return GRUB_ERR_NONE;
            }
          grub_cpu_idle ();
          continue;
        }

      switch (key)
        {
        case GRUB_TERM_KEY_RIGHT:
        case GRUB_TERM_KEY_LEFT:
          {
            unsigned next;

            if (key == GRUB_TERM_KEY_RIGHT)
              next = (current + 1) % card_count;
            else
              next = (current + card_count - 1) % card_count;

            if (next != current)
              {
                carousel_log (run->verbose,
                              "carousel: selecting card %u `%s' (from %u)\n",
                              next, run->manifest->cards[next].id, current);
                err = load_and_show_card (run, next,
                                          key == GRUB_TERM_KEY_RIGHT ? 1 : -1);
                if (err != GRUB_ERR_NONE)
                  return err;
                current = next;
              }

            if (run->manifest->timeout_seconds > 0)
              deadline = grub_get_time_ms () + timeout_ms;
            break;
          }

        case '\n':
        case '\r':
          carousel_log (run->verbose,
                        "carousel: Enter, executing card %u `%s'\n",
                        current, run->manifest->cards[current].id);
          *action = run->manifest->cards[current].action;
          *have_action = 1;
          return GRUB_ERR_NONE;

        case GRUB_TERM_ESC:
          carousel_log (run->verbose,
                        "carousel: Esc, returning to text menu\n");
          *have_action = 0;
          return GRUB_ERR_NONE;

        case 'q':
        case 'Q':
          carousel_log (run->verbose,
                        "carousel: shutdown key pressed\n");
          grub_memset (action, 0, sizeof (*action));
          action->type = CAROUSEL_ACTION_SHUTDOWN;
          *have_action = 1;
          return GRUB_ERR_NONE;

        default:
          /* Unrecognized keys are ignored and do not reset the timeout. */
          break;
        }
    }
}

static grub_err_t
grub_cmd_carousel (grub_command_t cmd __attribute__ ((unused)),
                   int argc, char **args)
{
  struct carousel_run run;
  struct carousel_action action;
  int have_action = 0;
  grub_err_t err;

  grub_memset (&run, 0, sizeof (run));
  grub_memset (&action, 0, sizeof (action));

  err = carousel_main (argc, args, &run, &action, &have_action);

  if (err == GRUB_ERR_NONE && have_action)
    {
      err = execute_action (&action);
      if (err == GRUB_ERR_NONE)
        err = grub_error (GRUB_ERR_UNKNOWN_OS,
                          N_("carousel action returned without booting or powering off"));
    }

  if (err != GRUB_ERR_NONE)
    {
      /*
       * Preserve the diagnostic across cleanup (restoring the video mode
       * can alter grub_errno), then paint it on the text console.
       */
      grub_error_push ();
      grub_loader_unset ();
      cleanup_run (&run);
      grub_error_pop ();

      grub_cls ();
      grub_print_error ();
      grub_wait_after_message ();
    }
  else
    {
      grub_error_push ();
      cleanup_run (&run);
      grub_error_pop ();
    }

  grub_errno = GRUB_ERR_NONE;
  return GRUB_ERR_NONE;
}

static grub_command_t cmd;

GRUB_MOD_INIT (carousel)
{
  cmd = grub_register_command ("carousel", grub_cmd_carousel,
                               N_("--bundle DIR --modes LIST [--verbose]"),
                               N_("Graphical card boot launcher."));
}

GRUB_MOD_FINI (carousel)
{
  if (cmd)
    grub_unregister_command (cmd);
}
