FROM debian:stable-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    gnupg \
    locales \
    tzdata \
    xvfb \
    x11vnc \
    novnc \
    websockify \
    openbox \
    fonts-liberation \
    fonts-noto-color-emoji \
    && install -d -m 0755 /etc/apt/keyrings \
    && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /etc/apt/keyrings/google-chrome.gpg \
    && echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends google-chrome-stable \
    && sed -i 's/^# *\(de_DE.UTF-8 UTF-8\)/\1/' /etc/locale.gen \
    && locale-gen de_DE.UTF-8 \
    && ln -snf /usr/share/zoneinfo/Europe/Berlin /etc/localtime \
    && echo "Europe/Berlin" > /etc/timezone \
    && rm -rf /var/lib/apt/lists/*

ENV LANG=de_DE.UTF-8 \
    LANGUAGE=de_DE:de \
    LC_ALL=de_DE.UTF-8 \
    TZ=Europe/Berlin \
    DISPLAY=:99

RUN groupadd -g 1000 browser \
    && useradd -m -u 1000 -g 1000 -s /bin/sh browser \
    && mkdir -p /profile /home/browser/.config/openbox /tmp/.X11-unix \
    && chmod 1777 /tmp/.X11-unix \
    && chown -R browser:browser /profile /home/browser

COPY openbox/menu.xml /etc/xdg/openbox/menu.xml
COPY openbox/menu.xml /home/browser/.config/openbox/menu.xml
COPY control.py /usr/local/bin/control.py
COPY entrypoint.sh /usr/local/bin/entrypoint.sh

RUN chown browser:browser /home/browser/.config/openbox/menu.xml \
    && chmod 0755 /usr/local/bin/control.py /usr/local/bin/entrypoint.sh

USER browser
WORKDIR /home/browser

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
