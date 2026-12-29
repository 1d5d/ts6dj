"""Turn an arbitrary source image into a picture-disc vinyl record.

The renderer paints at 3x resolution and downsamples with Lanczos, which keeps
the circular edge, spindle hole and fine groove pattern smooth in the 320x320
PNG that is returned to the client.
"""

from __future__ import annotations

import io
import math
from dataclasses import dataclass

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageOps, UnidentifiedImageError

from . import OUTPUT_SIZE

# Geometry is expressed in final (320x320) pixels.
R_OUTER = 150.0
R_FACE = 142.6
R_HOLE = 5.8
R_EYELET = 10.6

SCALE = 3  # supersampling factor
CANVAS = OUTPUT_SIZE * SCALE
CENTER = CANVAS / 2.0
FACE_PX = int(round(2 * R_FACE * SCALE))

# How the source rectangle is mapped onto the round disc face.
#   crop    - central square, cover-cropped (default, no distortion)
#   contain - whole image inscribed in the face, blurred backdrop around it
#   ring    - full 360-degree polar wrap around the spindle ("little planet")
#   stretch - whole image resized to the face square, aspect ratio ignored
RENDER_MODES = ("crop", "contain", "ring", "stretch")
ALLOWED_FORMATS = frozenset({"JPEG", "PNG", "WEBP"})
DEFAULT_MODE = "crop"

# Backdrop behind fitted artwork: share of the original brightness.
_BACKDROP_DIM = 0.44
# Part of the face circle used by an inscribed image (leaves a small margin).
_CONTAIN_MARGIN = 0.972
# Share of the panorama width crossfaded to hide the 360-degree seam.
_RING_SEAM_BLEND = 0.06
# The polar ring starts just outside the spindle eyelet.
_RING_INNER_RADIUS = R_EYELET + 1.4
_RING_SOURCE_MAX_WIDTH = 2048

# Palette (linear-ish sRGB floats in 0..1).
VINYL_DARK = np.array([0.050, 0.050, 0.058], dtype=np.float32)
VINYL_EDGE = np.array([0.090, 0.090, 0.100], dtype=np.float32)
WHITE = np.array([1.0, 0.985, 0.965], dtype=np.float32)

# A handful of visually distinct track gaps make the disc read as grooved
# rather than merely tinted with noise.
_TRACK_GAPS = (29.5, 43.0, 58.5, 72.0, 86.5, 101.0, 115.0, 128.5)


class ImageProcessingError(ValueError):
    """Raised when the supplied bytes cannot be used as an image."""

    def __init__(self, message: str, code: str = "invalid_image") -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def normalize_mode(mode: str | None) -> str:
    """Validate a render mode name; ``None`` or an empty string means default."""
    if mode is None:
        return DEFAULT_MODE
    value = str(mode).strip().lower()
    if not value:
        return DEFAULT_MODE
    if value not in RENDER_MODES:
        shown = value if len(value) <= 24 else value[:23] + "…"
        raise ImageProcessingError(
            f"Неизвестный режим «{shown}». Доступны: {', '.join(RENDER_MODES)}.",
            code="invalid_mode",
        )
    return value


@dataclass(frozen=True)
class RenderResult:
    data: bytes
    width: int = OUTPUT_SIZE
    height: int = OUTPUT_SIZE
    source_width: int | None = None
    source_height: int | None = None
    mode: str = DEFAULT_MODE


def _smoothstep(edge0: float, edge1: float, x: np.ndarray) -> np.ndarray:
    """Hermite step from 0 to 1 between two edges."""
    if edge0 == edge1:
        return (x >= edge1).astype(np.float32)
    t = np.clip((x - edge0) / (edge1 - edge0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def _open_source(data: bytes, max_pixels: int) -> tuple[Image.Image, int, int]:
    """Decode the first frame, honour EXIF rotation and enforce pixel limits."""
    if not data:
        raise ImageProcessingError("Файл пустой.")
    if len(data) > 0:
        # Explicit size check below replaces Pillow's heuristic bomb warning.
        Image.MAX_IMAGE_PIXELS = None
    try:
        image = Image.open(io.BytesIO(data))
    except (UnidentifiedImageError, OSError, ValueError, SyntaxError):
        raise ImageProcessingError(
            "Не удалось распознать изображение. Поддерживаются JPEG, PNG и WebP."
        ) from None

    with image:
        if image.format not in ALLOWED_FORMATS:
            raise ImageProcessingError(
                "Неподдерживаемый формат изображения. Поддерживаются JPEG, PNG и WebP.",
                code="unsupported_format",
            )
        try:
            source_width, source_height = image.size
        except Exception:  # pragma: no cover - defensive for odd plugins
            raise ImageProcessingError("Не удалось прочитать размеры изображения.") from None

        if source_width <= 0 or source_height <= 0:
            raise ImageProcessingError("Изображение имеет некорректные размеры.")
        if source_width * source_height > max_pixels:
            megapixels = max_pixels / 1_000_000
            raise ImageProcessingError(
                f"Слишком большое изображение: {source_width}×{source_height} px. "
                f"Максимум — {megapixels:g} млн пикселей.",
                code="too_many_pixels",
            )

        try:
            # Decode only as much as needed for JPEGs. The draft size is chosen
            # so the shorter side still covers the final face after cropping.
            if image.format == "JPEG":
                image.draft("RGB", (FACE_PX, FACE_PX))
            if getattr(image, "n_frames", 1) > 1:
                image.seek(0)
            image.load()

            # Preserve transparency information through the EXIF rotation.
            has_alpha = image.mode in ("RGBA", "LA", "PA", "RGBa", "La") or (
                image.mode == "P" and "transparency" in image.info
            )
            oriented = ImageOps.exif_transpose(image)
            if has_alpha:
                oriented = oriented.convert("RGBA")
            else:
                oriented = oriented.convert("RGB")
            return oriented, source_width, source_height
        except ImageProcessingError:
            raise
        except (OSError, ValueError, SyntaxError, MemoryError):
            raise ImageProcessingError(
                "Файл повреждён или формат изображения не поддерживается."
            ) from None


def _flatten_rgb(image: Image.Image, base: tuple[int, int, int] = (13, 13, 15)) -> Image.Image:
    """Return an opaque RGB copy; transparent pixels become dark vinyl."""
    if image.mode == "RGBA":
        backdrop = Image.new("RGBA", image.size, (*base, 255))
        return Image.alpha_composite(backdrop, image).convert("RGB")
    return image.convert("RGB")


def _to_face_array(image: Image.Image) -> np.ndarray:
    return np.asarray(image, dtype=np.float32) / 255.0


def _face_crop(image: Image.Image) -> np.ndarray:
    """Cover-crop the source to the central square (original behaviour)."""
    resized = ImageOps.fit(
        image, (FACE_PX, FACE_PX), method=Image.Resampling.LANCZOS, centering=(0.5, 0.5)
    )
    return _to_face_array(_flatten_rgb(resized))


def _face_stretch(image: Image.Image) -> np.ndarray:
    """Resize the whole source to the face square, ignoring its aspect ratio."""
    resized = image.resize((FACE_PX, FACE_PX), Image.Resampling.LANCZOS, reducing_gap=2.0)
    return _to_face_array(_flatten_rgb(resized))


def _backdrop(image: Image.Image) -> Image.Image:
    """Blurred, darkened cover-crop of the source used behind fitted artwork."""
    base = _flatten_rgb(image)
    small = ImageOps.fit(base, (72, 72), method=Image.Resampling.BILINEAR, centering=(0.5, 0.5))
    small = small.filter(ImageFilter.GaussianBlur(radius=6.0))
    return small.resize((FACE_PX, FACE_PX), Image.Resampling.BICUBIC)


def _face_contain(image: Image.Image) -> np.ndarray:
    """Inscribe the whole rectangle in the face circle over a blurred backdrop."""
    src_w, src_h = image.size
    # The largest rectangle with the source aspect ratio that fits in a circle
    # has its diagonal equal to the circle's diameter.
    fit_scale = (FACE_PX * _CONTAIN_MARGIN) / math.hypot(src_w, src_h)
    target_w = max(1, min(FACE_PX, int(round(src_w * fit_scale))))
    target_h = max(1, min(FACE_PX, int(round(src_h * fit_scale))))
    sharp = image.resize(
        (target_w, target_h), Image.Resampling.LANCZOS, reducing_gap=2.0
    )

    canvas = Image.eval(_backdrop(image), lambda value: int(value * _BACKDROP_DIM))
    x0 = (FACE_PX - target_w) // 2
    y0 = (FACE_PX - target_h) // 2

    # Soft drop shadow makes the inset picture read as a print on the label.
    radius = max(0, min(14, target_w // 6, target_h // 6))
    shadow_offset = 8
    if target_w >= 8 + shadow_offset and target_h >= 8 + shadow_offset:
        shadow = Image.new("L", (FACE_PX, FACE_PX), 0)
        ImageDraw.Draw(shadow).rounded_rectangle(
            (x0 + 2, y0 + shadow_offset, x0 + target_w - 3, y0 + target_h - 3 + shadow_offset),
            radius=radius,
            fill=255,
        )
        shadow = shadow.filter(ImageFilter.GaussianBlur(radius=10))
        shadow = shadow.point(lambda value: int(value * 0.55))
        canvas = Image.composite(Image.new("RGB", canvas.size, (0, 0, 0)), canvas, shadow)

    if sharp.mode == "RGBA":
        region = canvas.crop((x0, y0, x0 + target_w, y0 + target_h)).convert("RGBA")
        region.alpha_composite(sharp)
        canvas.paste(region.convert("RGB"), (x0, y0))
    else:
        canvas.paste(sharp.convert("RGB"), (x0, y0))

    # Faint highlight along the top edge separates the print from the backdrop.
    pixels = np.asarray(canvas, dtype=np.float32) / 255.0
    pixels[y0 : y0 + 1, x0 : x0 + target_w] = (
        pixels[y0 : y0 + 1, x0 : x0 + target_w] * 0.84 + 0.16
    )
    return pixels


def _sample_bilinear(source: np.ndarray, x: np.ndarray, y: np.ndarray) -> np.ndarray:
    """Sample an RGB array at pixel-edge coordinates ``x``/``y`` (wrapping-free)."""
    height, width = source.shape[:2]
    fx = np.clip(x - 0.5, 0.0, width - 1.0)
    fy = np.clip(y - 0.5, 0.0, height - 1.0)
    x0 = np.floor(fx).astype(np.int32)
    y0 = np.floor(fy).astype(np.int32)
    x1 = np.minimum(x0 + 1, width - 1)
    y1 = np.minimum(y0 + 1, height - 1)
    tx = (fx - x0).astype(np.float32)[..., None]
    ty = (fy - y0).astype(np.float32)[..., None]
    top = source[y0, x0] * (1.0 - tx) + source[y0, x1] * tx
    bottom = source[y1, x0] * (1.0 - tx) + source[y1, x1] * tx
    return top * (1.0 - ty) + bottom * ty


def _face_ring(image: Image.Image) -> np.ndarray:
    """Wrap the full panorama 360 degrees around the spindle.

    X becomes the angle and Y becomes the radius: the top of the source lands
    on the outer edge and the bottom surrounds the eyelet, giving the familiar
    "little planet" look. The last few percent of the width are crossfaded into
    the first columns so the seam where the right edge meets the left one is
    not visible.
    """
    rgb = _flatten_rgb(image)
    if rgb.width > _RING_SOURCE_MAX_WIDTH:
        new_h = max(1, int(round(rgb.height * _RING_SOURCE_MAX_WIDTH / rgb.width)))
        rgb = rgb.resize(
            (_RING_SOURCE_MAX_WIDTH, new_h), Image.Resampling.LANCZOS, reducing_gap=2.0
        )
    source = np.asarray(rgb, dtype=np.float32) / 255.0

    height, width = source.shape[:2]
    overlap = int(round(width * _RING_SEAM_BLEND))
    if overlap * 2 >= width:
        overlap = 0
    if overlap:
        ramp = (np.arange(overlap, dtype=np.float32) / overlap)[None, :, None]
        head = source[:, :overlap, :] * ramp + source[:, width - overlap :, :] * (1.0 - ramp)
        source = np.concatenate([head, source[:, overlap : width - overlap, :]], axis=1)
    height, width = source.shape[:2]

    centers = (np.arange(FACE_PX, dtype=np.float32) + 0.5) - FACE_PX / 2.0
    dx = centers[np.newaxis, :] / SCALE
    dy = centers[:, np.newaxis] / SCALE
    radius = np.sqrt(dx * dx + dy * dy)
    angle = np.arctan2(dy, dx)  # 0 on the right, increasing clockwise on screen
    u = (angle / (2.0 * math.pi)) % 1.0
    v = np.clip((radius - _RING_INNER_RADIUS) / (R_FACE - _RING_INNER_RADIUS), 0.0, 1.0)

    # u = 0 is the left edge of the panorama, v = 1 (outer edge) is its top.
    ring = _sample_bilinear(source, u * width, (1.0 - v) * height)

    inside = radius < _RING_INNER_RADIUS
    if np.any(inside):
        backdrop = _to_face_array(_backdrop(image)) * (_BACKDROP_DIM * 0.9)
        ring = np.where(inside[..., None], backdrop, ring)
    return np.clip(ring, 0.0, 1.0).astype(np.float32)


def _build_face(image: Image.Image, mode: str) -> np.ndarray:
    if mode == "crop":
        return _face_crop(image)
    if mode == "contain":
        return _face_contain(image)
    if mode == "ring":
        return _face_ring(image)
    if mode == "stretch":
        return _face_stretch(image)
    raise ImageProcessingError(  # pragma: no cover - guarded by normalize_mode
        f"Неизвестный режим «{mode}».", code="invalid_mode"
    )


def _render_array(face: np.ndarray) -> np.ndarray:
    """Compose the disc at supersampled resolution; returns float RGBA."""
    # Coordinates in final-pixel units for every high-resolution pixel centre.
    coords = (np.arange(CANVAS, dtype=np.float32) + 0.5 - CENTER) / SCALE
    x = coords[np.newaxis, :]
    y = coords[:, np.newaxis]
    r = np.sqrt(x * x + y * y)
    theta = np.arctan2(y, x)

    # --- Base disc and the printed face -----------------------------------
    rgb = np.empty((CANVAS, CANVAS, 3), dtype=np.float32)
    rgb[:] = VINYL_DARK

    # Place the face image in the centre of the canvas. Outside R_FACE its
    # contents are never blended in, so no separate circular mask is needed.
    offset = (CANVAS - FACE_PX) // 2
    face_full = VINYL_DARK + np.zeros((CANVAS, CANVAS, 3), dtype=np.float32)
    face_full[offset : offset + FACE_PX, offset : offset + FACE_PX] = face

    # Slightly deepen the print so it reads as ink under the groove texture.
    face_rgb = face_full * 0.935

    # Angular light direction shared by the sheen and rim highlights.
    light_angle = -0.82  # upper-right
    light_facing = 0.5 + 0.5 * np.cos(theta - light_angle)

    # Groove field: fine concentric ripples, slower warp and track gaps.
    ripple = np.sin(2.0 * math.pi * r / 2.15 + 0.5 * np.sin(r * 0.27))
    shimmer = np.sin(2.0 * math.pi * r / 0.82 + 1.3)
    gap_profile = np.zeros_like(r)
    gap_shoulder = np.zeros_like(r)
    for gap_r in _TRACK_GAPS:
        gap_profile += np.exp(-(((r - gap_r) / 0.85) ** 2))
        gap_profile += 0.65 * np.exp(-(((r - gap_r - 1.55) / 0.40) ** 2))
        gap_shoulder += np.exp(-(((r - gap_r - 1.05) / 0.55) ** 2))

    # Grooves live between a smooth centre eyelet and the lead-out lip.
    groove_zone = _smoothstep(R_EYELET + 2.0, R_EYELET + 9.0, r) * (
        1.0 - _smoothstep(R_FACE - 3.8, R_FACE - 0.8, r)
    )
    groove_light = (
        0.060 * ripple + 0.026 * shimmer - 0.285 * gap_profile + 0.085 * gap_shoulder
    ) * groove_zone
    face_rgb = face_rgb * (1.0 + groove_light[..., None])

    # Soft darkening towards the face edge and around the spindle.
    edge_shadow = _smoothstep(R_FACE - 9.0, R_FACE, r)
    face_rgb *= (1.0 - 0.34 * edge_shadow)[..., None]
    spindle_shadow = 1.0 - _smoothstep(R_EYELET + 0.8, R_EYELET + 11.0, r)
    face_rgb *= (1.0 - 0.32 * spindle_shadow)[..., None]

    # --- Specular sheen caught on the grooves -----------------------------
    def angular_distance(a: np.ndarray, axis: float) -> np.ndarray:
        return (a - axis + math.pi) % (2.0 * math.pi) - math.pi

    d_main = angular_distance(theta, light_angle + 0.18)
    d_second = angular_distance(theta, light_angle + math.pi + 0.18)
    beam_main = np.exp(-0.5 * (d_main / 0.070) ** 2)
    beam_second = 0.66 * np.exp(-0.5 * (d_second / 0.115) ** 2)
    beam_halo = 0.24 * np.exp(-0.5 * (d_main / 0.22) ** 2) + 0.15 * np.exp(
        -0.5 * (d_second / 0.30) ** 2
    )
    beam_radial = _smoothstep(9.0, 36.0, r) * (1.0 - 0.15 * _smoothstep(118.0, R_FACE, r))
    # The light catches groove crests, which makes the reflection feel etched.
    groove_bloom = (0.86 + 0.10 * ripple + 0.05 * shimmer) * groove_zone + (
        1.0 - groove_zone
    )
    sheen = (beam_main + beam_second + beam_halo) * beam_radial * groove_bloom * 0.235
    # A gentle directional falloff prevents the lower-left side looking flat.
    sheen += 0.018 * light_facing * _smoothstep(20.0, 100.0, r) * groove_zone
    sheen = np.clip(sheen, 0.0, 0.62).astype(np.float32)
    sheen_rgb = WHITE[None, None, :] * (0.88 + 0.12 * light_facing)[..., None]
    face_rgb = face_rgb * (1.0 - sheen[..., None]) + sheen_rgb * sheen[..., None]

    # --- Blend the face onto the disc -------------------------------------
    face_alpha = np.clip((R_FACE - r) * SCALE + 0.5, 0.0, 1.0)
    rgb = rgb * (1.0 - face_alpha[..., None]) + face_rgb * face_alpha[..., None]

    # --- Outer rim, bevel highlight and lead-out lip ----------------------
    rim = (r >= R_FACE) & (r <= R_OUTER)
    # Slightly lift the rim colour, with a shadow right where the face ends.
    rim_t = np.clip((r - R_FACE) / (R_OUTER - R_FACE), 0.0, 1.0)
    rim_rgb = VINYL_DARK + (VINYL_EDGE - VINYL_DARK) * (rim_t**0.7)[..., None]
    # Highlight on the rounded outer lip, brighter on the lit side.
    lip = np.exp(-(((r - (R_OUTER - 1.45)) / 0.52) ** 2))
    lip_light = lip * (0.34 + 0.66 * light_facing) * 0.46
    # Dark groove right inside the lip and at the very outer edge.
    inner_rim_shadow = np.exp(-(((r - (R_FACE + 0.9)) / 0.70) ** 2)) * 0.55
    outer_edge_dark = _smoothstep(R_OUTER - 1.0, R_OUTER, r) * 0.45
    rim_rgb = rim_rgb * (1.0 - inner_rim_shadow - outer_edge_dark)[..., None]
    rim_rgb = rim_rgb + WHITE[None, None, :] * lip_light[..., None]
    rgb = np.where(rim[..., None], rim_rgb, rgb)

    # A thin dark line marks the edge between print and vinyl rim.
    seam = np.exp(-(((r - (R_FACE + 0.15)) / 0.42) ** 2)) * 0.55
    rgb *= (1.0 - seam)[..., None]

    # --- Spindle eyelet (raised ring) and punched hole --------------------
    eyelet = 1.0 - _smoothstep(R_HOLE, R_EYELET, r)
    eyelet_rgb = np.empty_like(rgb)
    eyelet_rgb[:] = VINYL_DARK * 0.82
    # Raised eyelet catches light on its outer shoulder.
    eyelet_ring = np.exp(-(((r - (R_EYELET - 1.25)) / 0.58) ** 2))
    eyelet_ring_light = eyelet_ring * (0.38 + 0.62 * light_facing) * 0.42
    eyelet_rgb = eyelet_rgb + WHITE[None, None, :] * eyelet_ring_light[..., None]
    # Dark groove separating eyelet from printed grooves.
    eyelet_groove = np.exp(-(((r - (R_EYELET + 0.55)) / 0.52) ** 2)) * 0.70
    rgb = np.where(eyelet[..., None] > 0.0, rgb * (1.0 - eyelet_groove[..., None]), rgb)
    rgb = rgb * (1.0 - eyelet[..., None]) + eyelet_rgb * eyelet[..., None]

    # --- Alpha: circular disc minus the spindle hole ----------------------
    disc_alpha = np.clip((R_OUTER - r) * SCALE + 0.5, 0.0, 1.0)
    hole_alpha = np.clip((r - R_HOLE) * SCALE + 0.5, 0.0, 1.0)
    alpha = disc_alpha * hole_alpha
    # Keep RGB neutral and dark in fully transparent areas to avoid fringes.
    rgb = np.clip(rgb, 0.0, 1.0)

    rgba = np.empty((CANVAS, CANVAS, 4), dtype=np.float32)
    rgba[..., :3] = rgb
    rgba[..., 3] = alpha
    return rgba


def render_vinyl(
    data: bytes, *, max_pixels: int = 80_000_000, mode: str | None = DEFAULT_MODE
) -> RenderResult:
    """Render image bytes onto a transparent 320x320 picture disc (PNG)."""
    selected_mode = normalize_mode(mode)
    source, source_width, source_height = _open_source(data, max_pixels)
    face = _build_face(source, selected_mode)
    rgba = _render_array(face)

    # Float -> 8-bit -> Lanczos downsample. Using an RGBA resize preserves a
    # clean antialiased silhouette and the punched spindle hole.
    hi = Image.fromarray(np.clip(rgba * 255.0 + 0.5, 0, 255).astype(np.uint8), mode="RGBA")
    final = hi.resize((OUTPUT_SIZE, OUTPUT_SIZE), Image.Resampling.LANCZOS)

    buffer = io.BytesIO()
    final.save(buffer, format="PNG", optimize=True)
    return RenderResult(
        data=buffer.getvalue(),
        source_width=source_width,
        source_height=source_height,
        mode=selected_mode,
    )
