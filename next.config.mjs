/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // 의미 검색 모델(onnxruntime 네이티브 모듈)은 번들하지 않고 서버에서 그대로 불러옴
  experimental: {
    serverComponentsExternalPackages: ['@huggingface/transformers', 'onnxruntime-node', 'sharp'],
  },
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'image.aladin.co.kr',
      },
      {
        protocol: 'http',
        hostname: 'image.aladin.co.kr',
      },
      {
        protocol: 'https',
        hostname: 'lib.jnu.ac.kr',
      },
      {
        protocol: 'http',
        hostname: 'lib.jnu.ac.kr',
      }
    ],
  },
};

export default nextConfig;
