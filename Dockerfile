FROM python:3.12-slim

# 仅使用 Python 标准库，无需 pip 安装任何依赖。
WORKDIR /app

# 先拷贝程序与静态网页
COPY server.py ./server.py
COPY web ./web

# 以非 root 用户运行；端口 8000 无需特权
RUN useradd --create-home --uid 10001 braille \
    && chown -R braille:braille /app
USER braille

ENV HOST=0.0.0.0 \
    PORT=8000 \
    PYTHONUNBUFFERED=1

EXPOSE 8000

HEALTHCHECK --interval=10s --timeout=3s --start-period=3s --retries=3 \
    CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/api/health', timeout=2).status==200 else 1)"

CMD ["python", "-u", "server.py"]
