<script lang="ts">
	/** Nightmail's own crescent tile, from nightmail.dev/favicon.svg. */
	let {
		size = 48,
		class: className = ''
	}: {
		size?: number;
		class?: string;
	} = $props();
</script>

<svg
	class={className}
	width={size}
	height={size}
	viewBox="0 0 16 16"
	xmlns="http://www.w3.org/2000/svg"
	role="img"
	aria-label="Nightmail"
>
	<rect width="16" height="16" rx="3" fill="#0a0a0a" />
	<path
		fill="#fafafa"
		transform="translate(-1.611 -1.591) scale(0.019455)"
		d="M666.1,265.1c121.8,104 136.2,287 32.2,408.9c-104,121.8 -287,136.2 -408.9,32.2c-29.4,-25.1 -52.6,-54.9 -69.3,-87.2c108.1,33 230.3,1.4 308.4,-90c78.1,-91.4 90.1,-217.1 40.6,-318.7c34.6,11.5 67.6,29.7 97,54.8z"
	/>
</svg>
