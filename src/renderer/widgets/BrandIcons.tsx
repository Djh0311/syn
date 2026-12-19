import { useId, type SVGProps } from "react";
import { normalizeBrandId } from "../../shared/brandCatalog";
import { inferApiKeyModelVendor, parseApiKeyModelId } from "../../shared/contracts/apiKeyProviders";

type IconProps = SVGProps<SVGSVGElement>;

/** Authentic OpenAI rosette mark (for Codex & OpenAI models) */
export function OpenAIIcon({ className = "size-4", ...props }: IconProps) {
  return (
    <svg viewBox="100 100 411 411" fill="currentColor" aria-hidden="true" data-brand-icon="openai" className={className} {...props}>
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M252.794 108.802C289.191 99.0484 326.265 110.305 351.148 135.135C385.113 126.072 422.85 134.862 449.492 161.505C476.136 188.149 484.925 225.888 475.862 259.85V259.854C500.696 284.735 511.95 321.81 502.198 358.207C492.447 394.602 464.161 421.084 430.215 430.217C421.083 464.162 394.603 492.448 358.206 502.199C321.812 511.951 284.734 500.693 259.852 475.864C225.887 484.927 188.15 476.137 161.507 449.495C134.864 422.851 126.073 385.111 135.136 351.149C110.304 326.266 99.0496 289.192 108.801 252.795C118.552 216.4 146.84 189.918 180.784 180.785C189.917 146.841 216.396 118.553 252.794 108.802ZM374.292 407.145C374.292 411.271 372.092 415.086 368.517 417.148L283.723 466.102C302.487 480.585 327.555 486.459 352.217 479.852C386.997 470.532 410.068 439.312 410.555 405.006V317.717C410.555 315.08 409.125 312.621 406.843 311.303L374.292 292.509V407.145ZM251.868 415.897C248.296 417.959 243.893 417.959 240.317 415.897L155.526 366.942C152.366 390.436 159.811 415.08 177.866 433.136H177.863C203.325 458.594 241.896 462.962 271.85 446.232L347.449 402.586C349.735 401.268 351.148 398.8 351.148 396.163V358.579L251.868 415.897ZM368.602 220.628C366.319 219.309 363.474 219.318 361.191 220.637L328.641 239.431L427.921 296.749C431.496 298.811 433.697 302.627 433.697 306.752V404.661C455.622 395.654 473.244 376.881 479.851 352.218C489.169 317.442 473.668 281.85 444.201 264.274L368.602 220.628ZM177.303 206.34C155.377 215.348 137.756 234.122 131.148 258.783C121.832 293.561 137.331 329.153 166.799 346.727L242.398 390.373C244.68 391.692 247.525 391.684 249.807 390.366L282.357 371.572L183.078 314.253C179.504 312.189 177.303 308.375 177.303 304.251V206.34ZM259.849 279.145V331.858L305.5 358.213L351.15 331.858V279.145L305.5 252.789L259.849 279.145ZM327.276 144.9C308.512 130.418 283.445 124.543 258.782 131.15C224.002 140.471 200.931 171.691 200.445 205.995V293.286C200.445 295.923 201.875 298.381 204.158 299.7L236.707 318.493V203.856C236.707 199.731 238.909 195.916 242.483 193.853L327.276 144.9ZM433.137 177.867C407.675 152.407 369.103 148.038 339.149 164.769L263.55 208.415C261.265 209.734 259.852 212.202 259.852 214.838V252.423L359.132 195.105C362.703 193.041 367.108 193.041 370.682 195.105L455.473 244.06C458.635 220.567 451.189 195.922 433.135 177.867H433.137Z"
      />
    </svg>
  );
}

/** Authentic Anthropic Claude terracotta starburst */
export function ClaudeIcon({ className = "size-4", ...props }: IconProps) {
  return (
    <svg viewBox="0 0 256 257" fill="#d97757" aria-hidden="true" data-brand-icon="claude" className={className} {...props}>
      <path d="m50.228 170.321 50.357-28.257.843-2.463-.843-1.361h-2.462l-8.426-.518-28.775-.778-24.952-1.037-24.175-1.296-6.092-1.297L0 125.796l.583-3.759 5.12-3.434 7.324.648 16.202 1.101 24.304 1.685 17.629 1.037 26.118 2.722h4.148l.583-1.685-1.426-1.037-1.101-1.037-25.147-17.045-27.22-18.017-14.258-10.37-7.713-5.25-3.888-4.925-1.685-10.758 7-7.713 9.397.649 2.398.648 9.527 7.323 20.35 15.75L94.817 91.9l3.889 3.24 1.555-1.102.195-.777-1.75-2.917-14.453-26.118-15.425-26.572-6.87-11.018-1.814-6.61c-.648-2.723-1.102-4.991-1.102-7.778l7.972-10.823L71.42 0 82.05 1.426l4.472 3.888 6.61 15.101 10.694 23.786 16.591 32.34 4.861 9.592 2.592 8.879.973 2.722h1.685v-1.556l1.36-18.211 2.528-22.36 2.463-28.776.843-8.1 4.018-9.722 7.971-5.25 6.222 2.981 5.12 7.324-.713 4.73-3.046 19.768-5.962 30.98-3.889 20.739h2.268l2.593-2.593 10.499-13.934 17.628-22.036 7.778-8.749 9.073-9.657 5.833-4.601h11.018l8.1 12.055-3.628 12.443-11.342 14.388-9.398 12.184-13.48 18.147-8.426 14.518.778 1.166 2.01-.194 30.46-6.481 16.462-2.982 19.637-3.37 8.88 4.148.971 4.213-3.5 8.62-20.998 5.184-24.628 4.926-36.682 8.685-.454.324.519.648 16.526 1.555 7.065.389h17.304l32.21 2.398 8.426 5.574 5.055 6.805-.843 5.184-12.962 6.611-17.498-4.148-40.83-9.721-14-3.5h-1.944v1.167l11.666 11.406 21.387 19.314 26.767 24.887 1.36 6.157-3.434 4.86-3.63-.518-23.526-17.693-9.073-7.972-20.545-17.304h-1.36v1.814l4.73 6.935 25.017 37.59 1.296 11.536-1.814 3.76-6.481 2.268-7.13-1.297-14.647-20.544-15.1-23.138-12.185-20.739-1.49.843-7.194 77.448-3.37 3.953-7.778 2.981-6.48-4.925-3.436-7.972 3.435-15.749 4.148-20.544 3.37-16.333 3.046-20.285 1.815-6.74-.13-.454-1.49.194-15.295 20.999-23.267 31.433-18.406 19.702-4.407 1.75-7.648-3.954.713-7.064 4.277-6.286 25.47-32.405 15.36-20.092 9.917-11.6-.065-1.686h-.583L44.07 198.125l-12.055 1.555-5.185-4.86.648-7.972 2.463-2.593 20.35-13.999-.064.065Z" />
    </svg>
  );
}

const ANTIGRAVITY_PATH =
  "M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z";

/** Authentic Google Antigravity four-color A-arch mark (zero-filter radial gradient stack) */
export function AntigravityIcon({ className = "size-4", ...props }: IconProps) {
  const uid = useId().replace(/:/g, "");
  const redId = `syn-agy-red-${uid}`;
  const yelId = `syn-agy-yel-${uid}`;
  const grnId = `syn-agy-grn-${uid}`;
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" data-brand-icon="agy" className={className} {...props}>
      <defs>
        <radialGradient id={redId} cx="68%" cy="18%" r="55%">
          <stop offset="0%" stopColor="#FC413D" />
          <stop offset="100%" stopColor="#FC413D" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={yelId} cx="38%" cy="16%" r="52%">
          <stop offset="0%" stopColor="#FBBC04" />
          <stop offset="100%" stopColor="#FBBC04" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={grnId} cx="22%" cy="56%" r="55%">
          <stop offset="0%" stopColor="#00B95C" />
          <stop offset="100%" stopColor="#00B95C" stopOpacity="0" />
        </radialGradient>
      </defs>
      <path d={ANTIGRAVITY_PATH} fill="#3186FF" />
      <path d={ANTIGRAVITY_PATH} fill={`url(#${grnId})`} />
      <path d={ANTIGRAVITY_PATH} fill={`url(#${yelId})`} />
      <path d={ANTIGRAVITY_PATH} fill={`url(#${redId})`} />
    </svg>
  );
}

/** Authentic Google Gemini four-point sparkle mark (for Gemini & Google models) */
export function GeminiIcon({ className = "size-4", ...props }: IconProps) {
  const gradientId = `syn-gemini-grad-${useId().replace(/:/g, "")}`;
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" data-brand-icon="agy" className={className} {...props}>
      <defs>
        <linearGradient id={gradientId} x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4285F4" />
          <stop offset="35%" stopColor="#5B8CFF" />
          <stop offset="70%" stopColor="#9B72CB" />
          <stop offset="100%" stopColor="#D96570" />
        </linearGradient>
      </defs>
      <path
        fill={`url(#${gradientId})`}
        d="M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z"
      />
    </svg>
  );
}

/** Magpie / Lenny Gateway geometric mark (aligned with Pi / Magpie router aesthetic) */
export function GatewayIcon({ className = "size-4", ...props }: IconProps) {
  return (
    <svg viewBox="165.29 165.29 469.43 469.43" fill="currentColor" aria-hidden="true" data-brand-icon="gateway" className={className} {...props}>
      <path
        fillRule="evenodd"
        d="M165.29 165.29H517.36V400H400V517.36H282.65V634.72H165.29ZM282.65 282.65V400H400V282.65Z"
      />
      <path d="M517.36 400H634.72V634.72H517.36Z" opacity="0.72" />
    </svg>
  );
}

/** Authentic Cursor mark */
export function CursorIcon({ className = "size-4", ...props }: IconProps) {
  return (
    <svg viewBox="0 0 466.73 532.09" fill="currentColor" aria-hidden="true" data-brand-icon="cursor" className={className} {...props}>
      <path d="M457.43,125.94L244.42,2.96c-6.84-3.95-15.28-3.95-22.12,0L9.3,125.94c-5.75,3.32-9.3,9.46-9.3,16.11v247.99c0,6.65,3.55,12.79,9.3,16.11l213.01,122.98c6.84,3.95,15.28,3.95,22.12,0l213.01-122.98c5.75-3.32,9.3-9.46,9.3-16.11v-247.99c0-6.65-3.55-12.79-9.3-16.11h-.01ZM444.05,151.99l-205.63,356.16c-1.39,2.4-5.06,1.42-5.06-1.36v-233.21c0-4.66-2.49-8.97-6.53-11.31L24.87,145.67c-2.4-1.39-1.42-5.06,1.36-5.06h411.26c5.84,0,9.49,6.33,6.57,11.39h-.01Z" />
    </svg>
  );
}

/** Official DeepSeek whale mark */
export function DeepSeekIcon({ className = "size-4", ...props }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" data-brand-icon="deepseek" className={className} {...props}>
      <path
        fill="#4D6BFE"
        d="M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z"
      />
    </svg>
  );
}

/** Official Cognition Devin interlocking tri-color hexagonal mark */
export function DevinIcon({ className = "size-4", ...props }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" data-brand-icon="devin" className={className} {...props}>
      <path
        fill="#4E82EE"
        d="M2.033 9.867l2.554 1.483a.589.589 0 00.592 0l2.554-1.483.01-.008a.608.608 0 00.11-.084l.013-.015a.631.631 0 00.076-.1c.003-.005.008-.01.01-.016a.558.558 0 00.052-.125l.007-.028a.611.611 0 00.019-.14V7.868c0-.572.307-1.105.8-1.392a1.595 1.595 0 011.598 0l1.277.742a.54.54 0 00.129.053l.028.01c.044.01.088.015.133.016h.006l.013-.002a.587.587 0 00.27-.074l.011-.004 2.554-1.483a.596.596 0 00.297-.516V2.253a.595.595 0 00-.297-.516L12.293.257a.587.587 0 00-.591 0L9.148 1.737l-.01.01a.609.609 0 00-.109.083l-.014.015a.632.632 0 00-.076.1c-.003.005-.008.01-.01.016a.57.57 0 00-.052.124l-.007.028a.612.612 0 00-.018.14v1.483c0 .572-.307 1.105-.8 1.393a1.597 1.597 0 01-1.599 0l-1.276-.742a.603.603 0 00-.13-.053l-.028-.008a.658.658 0 00-.133-.018h-.02a.57.57 0 00-.269.074c-.003.002-.008.002-.012.005L2.033 5.872a.596.596 0 00-.297.515v2.966c0 .213.113.41.297.515z"
      />
      <path
        fill="#21C19A"
        d="M15.943 10.607a1.596 1.596 0 011.599 0l1.276.74c.041.025.085.04.13.055l.028.008c.043.01.088.016.133.018h.005c.005 0 .01-.002.014-.003a.474.474 0 00.122-.016l.021-.005a.616.616 0 00.126-.052c.004-.002.009-.002.013-.005l2.554-1.482a.597.597 0 00.297-.516V6.383a.596.596 0 00-.297-.515l-2.552-1.483a.587.587 0 00-.592 0l-2.553 1.482-.011.008a.61.61 0 00-.108.084l-.014.016a.637.637 0 00-.076.1c-.003.005-.008.01-.01.016a.57.57 0 00-.052.124l-.007.029a.612.612 0 00-.018.14v1.482c0 .572-.307 1.105-.8 1.393a1.597 1.597 0 01-1.599 0l-1.276-.742a.584.584 0 00-.13-.053l-.028-.008a.62.62 0 00-.133-.018h-.02a.587.587 0 00-.269.074l-.012.004L9.15 10a.596.596 0 00-.296.516v2.966c0 .212.112.409.296.515l2.554 1.483s.008.002.012.005c.04.022.082.04.126.052l.02.004a.57.57 0 00.123.017l.014.002h.006c.054 0 .108-.01.16-.025a.587.587 0 00.13-.054l1.277-.741a1.597 1.597 0 012.398 1.392v1.482c0 .049.007.095.019.14l.007.028a.619.619 0 00.051.125c.004.006.008.01.01.016a.6.6 0 00.076.1l.014.015c.033.032.069.06.108.084.004.002.006.006.011.008l2.554 1.483a.59.59 0 00.593 0l2.554-1.483a.597.597 0 00.296-.516v-2.965a.595.595 0 00-.296-.516l-2.554-1.483s-.008-.002-.012-.005a.54.54 0 00-.126-.051c-.007-.003-.013-.003-.02-.005a.635.635 0 00-.125-.017h-.018a.557.557 0 00-.16.026.588.588 0 00-.13.053l-1.276.742a1.595 1.595 0 01-1.598 0 1.615 1.615 0 010-2.785l-.005-.001z"
      />
      <path
        fill="#0294DE"
        d="M14.848 18.265l-2.554-1.482-.012-.005a.526.526 0 00-.126-.052c-.007-.002-.014-.002-.02-.005a.64.64 0 00-.124-.017h-.02a.56.56 0 00-.16.026.588.588 0 00-.13.053l-1.276.742a1.594 1.594 0 01-1.598 0c-.493-.286-.8-.82-.8-1.393V14.65a.563.563 0 00-.018-.14l-.008-.028a.604.604 0 00-.051-.124l-.01-.017a.603.603 0 00-.076-.1l-.014-.015a.596.596 0 00-.109-.084c-.003-.002-.005-.006-.01-.008L5.178 12.65a.587.587 0 00-.591 0l-2.554 1.483a.596.596 0 00-.297.516v2.965c0 .213.113.41.297.516l2.554 1.483.012.004a.618.618 0 00.267.074l.016.002h.007a.55.55 0 00.16-.026.584.584 0 00.129-.053l1.277-.742a1.597 1.597 0 012.398 1.393v1.482c0 .05.007.095.019.14l.007.028c.013.044.03.085.051.125l.01.016c.022.036.047.07.076.1l.014.015c.032.032.069.06.109.084l.01.008 2.554 1.483a.587.587 0 00.593 0l2.554-1.483a.596.596 0 00.296-.515v-2.966a.596.596 0 00-.296-.516h-.002z"
      />
    </svg>
  );
}

/** Official Factory.ai sunburst emblem */
export function FactoryIcon({ className = "size-4", ...props }: IconProps) {
  return (
    <svg viewBox="0 0 67 65" fill="none" aria-hidden="true" data-brand-icon="factory" className={className} {...props}>
      <path
        fill="currentColor"
        d="M47.75 11.15a.867.867 0 0 1-.671-.806.84.84 0 0 1 .067-.362c1.688-4.007 2.433-7.213 1.23-8.555-3.183-3.56-15.952 3.52-20.024 5.919a.9.9 0 0 1-1.273-.41c-1.711-3.998-3.51-6.78-5.334-6.9-4.833-.323-8.73 13.49-9.87 17.992a.85.85 0 0 1-.459.563.9.9 0 0 1-.737.027c-4.109-1.647-7.398-2.373-8.773-1.2-3.651 3.104 3.609 15.557 6.068 19.528a.85.85 0 0 1-.11 1.031.9.9 0 0 1-.31.21C3.455 39.856.604 41.61.478 43.389c-.329 4.713 13.834 8.513 18.452 9.625q.186.046.337.163a.87.87 0 0 1 .332.642.84.84 0 0 1-.067.362c-1.688 4.007-2.433 7.214-1.23 8.555 3.183 3.561 15.954-3.519 20.025-5.917a.9.9 0 0 1 1.058.107.9.9 0 0 1 .215.302c1.711 3.997 3.509 6.779 5.334 6.9 4.833.322 8.73-13.49 9.868-17.993a.85.85 0 0 1 .168-.33.88.88 0 0 1 .659-.324.9.9 0 0 1 .371.066c4.109 1.647 7.397 2.372 8.773 1.2 3.651-3.105-3.61-15.559-6.07-19.53a.85.85 0 0 1 .111-1.03.9.9 0 0 1 .31-.21c4.1-1.67 6.952-3.424 7.075-5.203.331-4.713-13.833-8.513-18.45-9.623m-5.546-4.518c.93 1.624-3.858 12.446-7.42 20.015a.7.7 0 0 1-.28.303.71.71 0 0 1-.796-.059.7.7 0 0 1-.23-.341c-1.439-4.921-3.082-10.704-4.841-15.612a.84.84 0 0 1 .01-.594.87.87 0 0 1 .401-.446c4.392-2.34 11.908-5.446 13.156-3.266m-21.048 1.34c1.833.507 6.294 11.46 9.264 19.268a.67.67 0 0 1-.2.754.71.71 0 0 1-.794.08c-4.589-2.485-9.94-5.444-14.743-7.702a.87.87 0 0 1-.422-.427.84.84 0 0 1-.04-.591c1.414-4.679 4.471-12.063 6.935-11.383M7.243 23.433c1.664-.906 12.762 3.763 20.522 7.235.13.058.239.154.311.274a.67.67 0 0 1-.06.776.7.7 0 0 1-.35.225c-5.045 1.403-10.976 3.006-16.01 4.721a.9.9 0 0 1-.607-.01.88.88 0 0 1-.456-.391c-2.395-4.284-5.586-11.613-3.35-12.83M8.617 43.96c.519-1.788 11.752-6.14 19.758-9.035a.72.72 0 0 1 .773.195.67.67 0 0 1 .081.774c-2.548 4.475-5.582 9.694-7.898 14.377a.87.87 0 0 1-.437.413.9.9 0 0 1-.607.039c-4.797-1.37-12.37-4.36-11.67-6.763m15.855 13.568c-.93-1.623 3.859-12.446 7.42-20.014a.7.7 0 0 1 .28-.303.715.715 0 0 1 .796.059.7.7 0 0 1 .23.34c1.439 4.92 3.083 10.705 4.841 15.613a.84.84 0 0 1-.01.593.87.87 0 0 1-.402.445c-4.391 2.335-11.908 5.447-13.15 3.267zm21.049-1.34c-1.836-.506-6.297-11.461-9.266-19.269a.67.67 0 0 1 .2-.755.71.71 0 0 1 .795-.078c4.587 2.484 9.94 5.445 14.742 7.703.189.088.339.24.423.426a.84.84 0 0 1 .039.592c-1.413 4.686-4.47 12.063-6.933 11.381m13.912-15.462c-1.665.907-12.762-3.763-20.523-7.236a.7.7 0 0 1-.311-.273.67.67 0 0 1 .06-.777.7.7 0 0 1 .35-.225c5.046-1.402 10.975-3.005 16.009-4.72a.9.9 0 0 1 .609.01.88.88 0 0 1 .457.392c2.393 4.282 5.584 11.613 3.349 12.829M58.06 20.2c-.521 1.79-11.753 6.14-19.759 9.036a.72.72 0 0 1-.774-.195.67.67 0 0 1-.08-.776c2.547-4.474 5.581-9.694 7.897-14.377a.87.87 0 0 1 .437-.412.9.9 0 0 1 .607-.038c4.797 1.377 12.37 4.359 11.672 6.762"
      />
    </svg>
  );
}

/** Official Warp terminal mark */
export function WarpIcon({ className = "size-4", ...props }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" data-brand-icon="warp" className={className} {...props}>
      <path
        fill="currentColor"
        d="M12.035 2.723h9.253A2.71 2.71 0 0 1 24 5.435v10.529a2.71 2.71 0 0 1-2.712 2.713H8.047Zm-1.681 2.6L6.766 19.677h5.598l-.399 1.6H2.712A2.71 2.71 0 0 1 0 18.565V8.036a2.71 2.71 0 0 1 2.712-2.712Z"
      />
    </svg>
  );
}

export function OmpIcon({ className = "size-4", ...props }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" data-brand-icon="omp" className={className} {...props}>
      <circle cx="12" cy="12" r="10" fill="#7654C1" />
      <path d="M6.5 8.5H18M10 9l-2 7M15 9v5q0 2 2.5 2" stroke="white" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

/** OpenCode CLI geometric frame mark */
export function OpenCodeIcon({ className = "size-4", ...props }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" data-brand-icon="opencode" className={className} {...props}>
      <path
        fill="currentColor"
        fillRule="evenodd"
        clipRule="evenodd"
        d="M4 3h16a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Zm3 3.5v11h10v-11H7Zm2.5 2.5h5v6h-5V9Z"
      />
    </svg>
  );
}

/** Sunset Hermes archived badge mark (read-only historical threads) */
export function LegacyHermesIcon({ className = "size-4", ...props }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" data-brand-icon="hermes" className={className} {...props}>
      <path
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M4 7.5h16M5.5 7.5l1 11.5a1.5 1.5 0 0 0 1.5 1.3h8a1.5 1.5 0 0 0 1.5-1.3l1-11.5M9 4.5h6M10 12.5h4"
      />
    </svg>
  );
}

/** Generic API Key channel vendor fallback mark */
export function ApiKeyBrandIcon({ className = "size-4", ...props }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" data-brand-icon="apikey" className={className} {...props}>
      <path
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M15 7a4 4 0 1 0-3.87 5H6l-3 3v3h3l1.5-1.5L9 18l2-2v-1.13A4 4 0 0 0 15 7Zm0 1.5a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3Z"
      />
    </svg>
  );
}

/** Pick the authentic brand mark for an execution entry */
export function ProviderBrandIcon({ id, className = "size-4" }: { id: string; className?: string }) {
  const canonical = normalizeBrandId(id);
  if (canonical === "omp") return <OmpIcon className={className} />;
  if (canonical === "opencode") {
    return <OpenCodeIcon className={className} />;
  }
  if (canonical === "hermes" || /^hermes[:-]/i.test(id.trim())) {
    return <LegacyHermesIcon className={className} />;
  }
  if (canonical === "apikey" || /^apikey(?:\/|:|$)/i.test(id.trim())) {
    return <ApiKeyBrandIcon className={className} />;
  }
  if (canonical === "agy") {
    return <AntigravityIcon className={className} />;
  }
  if (canonical.includes("gemini") || canonical.includes("google")) {
    return <GeminiIcon className={className} />;
  }
  if (canonical === "codex" || canonical.includes("openai") || canonical.includes("chatgpt")) {
    return <OpenAIIcon className={className} />;
  }
  if (canonical === "claude" || canonical.includes("anthropic")) {
    return <ClaudeIcon className={className} />;
  }
  if (canonical === "devin" || canonical.includes("cognition")) {
    return <DevinIcon className={className} />;
  }
  if (canonical === "cursor") {
    return <CursorIcon className={className} />;
  }
  if (canonical === "factory" || canonical.includes("factory") || canonical.includes("droid")) {
    return <FactoryIcon className={className} />;
  }
  if (canonical === "warp" || canonical.includes("warp") || canonical === "oz" || canonical.includes("warp-oz")) {
    return <WarpIcon className={className} />;
  }
  if (canonical.includes("deepseek")) {
    return <DeepSeekIcon className={className} />;
  }
  if (canonical === "lenny" || canonical.includes("magpie") || canonical === "pi") {
    return <GatewayIcon className={className} />;
  }
  return <GatewayIcon className={className} />;
}

/** Pick the authentic vendor mark for an individual model (by vendor/group or model name) */
export function ModelVendorIcon({
  group,
  modelId,
  name,
  fallbackEntryId,
  className = "size-3.5",
}: {
  group?: string;
  modelId?: string;
  name?: string;
  fallbackEntryId?: string;
  className?: string;
}) {
  const hay = `${group ?? ""} ${modelId ?? ""} ${name ?? ""}`.toLowerCase();
  const groupBrand = group ? normalizeBrandId(group) : "";
  if (
    groupBrand === "devin" ||
    hay.includes("fusion") ||
    hay.includes("devin") ||
    hay.includes("cognition") ||
    /\bswe-\d/.test(hay)
  ) {
    return <DevinIcon className={className} />;
  }
  if (
    groupBrand === "claude" ||
    hay.includes("claude") ||
    hay.includes("anthropic") ||
    hay.includes("opus") ||
    hay.includes("sonnet") ||
    hay.includes("haiku")
  ) {
    return <ClaudeIcon className={className} />;
  }
  if (hay.includes("gemini") || hay.includes("google") || hay.includes("orchestrator")) {
    return <GeminiIcon className={className} />;
  }
  if (groupBrand === "agy" || hay.includes("antigravity")) {
    return <AntigravityIcon className={className} />;
  }
  if (
    groupBrand === "codex" ||
    hay.includes("gpt") ||
    hay.includes("openai") ||
    hay.includes("codex") ||
    /\bo[134](?:-|\b)/i.test(hay) ||
    /\b[56]\.\d\s+(sol|astra|terra|luna)\b/.test(hay)
  ) {
    return <OpenAIIcon className={className} />;
  }
  if (hay.includes("deepseek")) return <DeepSeekIcon className={className} />;
  if (groupBrand === "cursor" || hay.includes("cursor")) return <CursorIcon className={className} />;
  if (groupBrand === "factory" || hay.includes("factory") || hay.includes("droid")) {
    return <FactoryIcon className={className} />;
  }
  if (groupBrand === "warp" || hay.includes("warp") || /\boz\b/.test(hay) || hay.includes("warp-oz")) {
    return <WarpIcon className={className} />;
  }
  return <ProviderBrandIcon id={fallbackEntryId ?? ""} className={className} />;
}

function renderApiKeyVendorIcon(modelId: string, name?: string, className = "size-3.5") {
  const parsed = parseApiKeyModelId(modelId);
  const vendor = inferApiKeyModelVendor({ id: parsed?.modelId ?? modelId, displayName: name });
  if (vendor === "Anthropic") return <ClaudeIcon className={className} />;
  if (vendor === "OpenAI") return <OpenAIIcon className={className} />;
  if (vendor === "Google") return <GeminiIcon className={className} />;
  if (vendor === "DeepSeek") return <DeepSeekIcon className={className} />;
  return <ApiKeyBrandIcon className={className} />;
}

/** Pick the thread-list brand mark by selected entry / API Key vendor group (9-level §5.3 priority) */
export function ThreadBrandIcon({
  entryId,
  modelId,
  name,
  defaultModelByEntry,
  className = "size-3.5",
}: {
  entryId?: string | null;
  modelId?: string | null;
  name?: string;
  defaultModelByEntry?: Record<string, string>;
  className?: string;
}) {
  const rawEntryId = (entryId ?? "").trim();
  const canonicalEntry = normalizeBrandId(rawEntryId);
  const trimmedModelId = (modelId ?? "").trim();
  const effectiveModelId =
    trimmedModelId ||
    (entryId ? defaultModelByEntry?.[entryId] : undefined) ||
    (canonicalEntry !== "unknown" ? defaultModelByEntry?.[canonicalEntry] : undefined) ||
    "";

  if (parseApiKeyModelId(effectiveModelId) || canonicalEntry === "apikey") {
    return renderApiKeyVendorIcon(effectiveModelId, name, className);
  }
  if (canonicalEntry === "omp") return <OmpIcon className={className} />;
  if (canonicalEntry === "opencode") return <OpenCodeIcon className={className} />;
  if (canonicalEntry === "agy") return <AntigravityIcon className={className} />;
  if (canonicalEntry === "codex") return <OpenAIIcon className={className} />;
  if (canonicalEntry === "claude") return <ClaudeIcon className={className} />;
  if (canonicalEntry === "devin") return <DevinIcon className={className} />;
  if (canonicalEntry === "lenny" || /^lenny(?::model)?\//i.test(effectiveModelId)) {
    return <GatewayIcon className={className} />;
  }
  if (/^(?:hermes|hermes[:-])/i.test(rawEntryId)) return <LegacyHermesIcon className={className} />;
  if (
    canonicalEntry === "cursor" ||
    canonicalEntry === "factory" ||
    canonicalEntry === "droid" ||
    canonicalEntry === "warp" ||
    canonicalEntry === "oz" ||
    canonicalEntry === "warp-oz" ||
    canonicalEntry.includes("deepseek")
  ) {
    return <ProviderBrandIcon id={rawEntryId} className={className} />;
  }
  return (
    <ModelVendorIcon
      modelId={effectiveModelId || undefined}
      name={name}
      fallbackEntryId={rawEntryId || undefined}
      className={className}
    />
  );
}
