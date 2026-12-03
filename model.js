// Generated from model.json — loaded as a script so the app also works from file://
window.BURNSCAN_MODEL = {
  "name": "starter-logreg-v1",
  "type": "logistic_regression",
  "provenance": "STARTER model: hand-calibrated so the decision boundary sits near the USGS low-severity dNBR threshold (~0.10, Key & Benson 2006), tightened for healthy post-fire vegetation and helped by the SWIR NBR2 change. It has NOT been fit to labelled data. Run train/train.py on real fire perimeters to replace it.",
  "features": [
    "dNBR",
    "postNBR",
    "preNBR",
    "dNBR2"
  ],
  "mean": [
    0,
    0,
    0,
    0
  ],
  "std": [
    1,
    1,
    1,
    1
  ],
  "coef": [
    28,
    -3,
    0,
    8
  ],
  "intercept": -2.14,
  "threshold": 0.5
};
