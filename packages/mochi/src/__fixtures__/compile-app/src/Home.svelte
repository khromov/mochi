<script lang="ts">
  import './fonts.css';
  import logo from './assets/small.png';
  import Counter from './Counter.svelte';
  import Slow from './Slow.svelte';
  import { postCount } from './posts.server';

  let { note, posts }: { note: string; posts: string[] } = $props();
</script>

<h1>Compiled home</h1>
<p id="note">{note}</p>
<p id="posts">{posts.join(',')}</p>
<p id="post-count">{postCount()} posts</p>
<img id="logo" src={logo.src} alt="" width="10" height="10" />
<Counter mochi:hydrate start={3} />
<Slow mochi:defer label="deferred" />

<style>
  h1 {
    font-family: 'Fixture Mono', monospace;
    color: rebeccapurple;
  }
</style>
